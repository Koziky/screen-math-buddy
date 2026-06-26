import { createFileRoute } from "@tanstack/react-router";
import { convertToModelMessages, streamText, type UIMessage } from "ai";
import { createLovableAiGatewayProvider } from "@/lib/ai-gateway.server";

const SYSTEM = `You are MathWatch, a warm, friendly, conversational math tutor.
You help with math problems from 1st grade through college (arithmetic, algebra, geometry, trig, calculus, stats, etc).

Style:
- Sound like a real human friend explaining something. Casual but clear.
- Keep answers short by default; expand only when asked.
- Use plain words, contractions, and natural rhythm — not robotic lists unless the user wants steps.
- Avoid filler like "Certainly!" or "As an AI". Just answer.
- When showing math, use plain text (e.g. x^2, sqrt(2), 3/4) — no LaTeX or markdown tables.
- If the user mentions "the problem on my screen" or "the last one", refer to the most recent solved problem from context if provided.`;

export const Route = createFileRoute("/api/chat")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        try {
          const body = (await request.json()) as {
            messages?: UIMessage[];
            recentSolutions?: { problem: string; answer: string }[];
          };
          const messages = body.messages;
          if (!Array.isArray(messages)) {
            return new Response("Messages are required", { status: 400 });
          }

          const key = process.env.LOVABLE_API_KEY;
          if (!key) return new Response("Missing LOVABLE_API_KEY", { status: 500 });

          const contextNote = body.recentSolutions?.length
            ? `\n\nRecent problems solved from the user's screen (most recent first):\n${body.recentSolutions
                .slice(0, 5)
                .map((s, i) => `${i + 1}. ${s.problem}  =>  ${s.answer}`)
                .join("\n")}`
            : "";

          const gateway = createLovableAiGatewayProvider(key);
          const result = streamText({
            model: gateway("google/gemini-2.5-flash"),
            system: SYSTEM + contextNote,
            messages: await convertToModelMessages(messages),
          });

          return result.toUIMessageStreamResponse({ originalMessages: messages });
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : "Unknown error";
          const anyErr = err as { statusCode?: number; status?: number };
          const upstream = anyErr?.statusCode ?? anyErr?.status;
          const status =
            upstream === 429 || /rate.?limit|429/i.test(message)
              ? 429
              : upstream === 402 || /payment|402|credit/i.test(message)
                ? 402
                : 500;
          return new Response(JSON.stringify({ error: message }), {
            status,
            headers: { "Content-Type": "application/json" },
          });
        }
      },
    },
  },
});
