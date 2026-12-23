// Only the provider is simulated. Pi runs its real agent loop, summary and session persistence.
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

export default function local(pi) {
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  pi.registerProvider("tree-test", {
    apiKey: "offline", api: "tree-test", baseUrl: "https://test.invalid",
    models: [{ id: "local", name: "Local", reasoning: false, input: ["text"], cost,
      contextWindow: 128000, maxTokens: 8192 }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
        stopReason: "pending", timestamp: Date.now(),
        usage: { ...cost, input: 1, output: 1, totalTokens: 2, cost: { ...cost, total: 0 } },
      };
      const last = context.messages.findLast(e => e.role === "user")?.content;
      const prompt = typeof last === "string" ? last : last?.[0]?.text ?? "";
      stream.push({ type: "start", partial: message });
      if (prompt === "inspect" && context.messages.at(-1)?.role === "user") {
        // Let Pi run a real tool. Only the result, not this textless call, is a default tree row.
        const toolCall = { type: "toolCall", id: "test-read", name: "read", arguments: { path: "note.txt" } };
        message.content.push(toolCall);
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
        message.stopReason = "toolUse";
      } else {
        const text = prompt.length > 100 ? "Merged branch." : `reply ${prompt}`;
        message.content.push({ type: "text", text: "" });
        stream.push({ type: "text_start", contentIndex: 0, partial: message });
        message.content[0].text = text;
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
        stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
        message.stopReason = "stop";
      }
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    },
  });
}
