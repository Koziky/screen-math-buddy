import { createFileRoute } from "@tanstack/react-router";
import { generateText } from "ai";
import { z } from "zod";
import { createLovableAiGatewayProvider } from "@/lib/ai-gateway.server";

const BodySchema = z.object({
  imageDataUrl: z.string().min(20),
  lastAnswered: z.string().optional(),
});

const SYSTEM = `You are an expert math tutor capable of solving problems from 1st grade through college level (arithmetic, algebra, geometry, trig, calculus, linear algebra, statistics, discrete math, etc).

You will be shown a screenshot. Your job:
1. Look for ONE clear, currently visible math problem/equation/word problem.
2. If none exists, respond with EXACTLY: NO_PROBLEM
3. If the visible problem is the SAME one you were told was "lastAnswered", respond with EXACTLY: SAME
4. Otherwise respond in this exact format and nothing else:

PROBLEM: <the math problem, cleanly typeset in plain text>
ANSWER: <the final answer only, concise>
STEPS: <2-5 short steps explaining how to solve it>

Be accurate. Double check arithmetic. Prefer exact answers (fractions, radicals) over decimals unless decimals are requested.`;

export const Route = createFileRoute("/api/solve")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        try {
          const json = await request.json();
          const { imageDataUrl, lastAnswered } = BodySchema.parse(json);

          const key = process.env.LOVABLE_API_KEY;
          if (!key) return new Response("Missing LOVABLE_API_KEY", { status: 500 });

          const gateway = createLovableAiGatewayProvider(key);
          const model = gateway("google/gemini-2.5-flash");

          const { text } = await generateText({
            model,
            messages: [
              { role: "system", content: SYSTEM },
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: `Find and solve the math problem in this image. ${
                      lastAnswered ? `Previously answered problem: "${lastAnswered}". If it's the same one, reply SAME.` : ""
                    }`,
                  },
                  { type: "image", image: imageDataUrl },
                ],
              },
            ],
          });

          const trimmed = text.trim();
          if (/^NO_PROBLEM/i.test(trimmed)) return Response.json({ status: "none" });
          if (/^SAME/i.test(trimmed)) return Response.json({ status: "same" });

          const problem = /PROBLEM:\s*([\s\S]*?)\n\s*ANSWER:/i.exec(trimmed)?.[1]?.trim() ?? "";
          const answer = /ANSWER:\s*([\s\S]*?)(?:\n\s*STEPS:|$)/i.exec(trimmed)?.[1]?.trim() ?? "";
          const steps = /STEPS:\s*([\s\S]*)$/i.exec(trimmed)?.[1]?.trim() ?? "";

          if (!problem || !answer) {
            return Response.json({ status: "solved", problem: "Detected problem", answer: trimmed, steps: "" });
          }
          return Response.json({ status: "solved", problem, answer, steps });
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : "Unknown error";
          const anyErr = err as {
            statusCode?: number;
            status?: number;
            responseBody?: string;
            cause?: { statusCode?: number; status?: number; message?: string };
          };
          const upstream =
            anyErr?.statusCode ?? anyErr?.status ?? anyErr?.cause?.statusCode ?? anyErr?.cause?.status;
          const combined = `${message} ${anyErr?.cause?.message ?? ""} ${anyErr?.responseBody ?? ""}`;
          const isRate =
            upstream === 429 || /rate.?limit|429|too\s*many\s*requests/i.test(combined);
          const isCredits =
            upstream === 402 || /payment|402|credit|insufficient/i.test(combined);
          const status = isRate ? 429 : isCredits ? 402 : 500;
          return new Response(JSON.stringify({ error: message }), {
            status,
            headers: { "Content-Type": "application/json" },
          });
        }
      },
    },
  },
});
