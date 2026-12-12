import { parseTranscriptEvent, type TranscriptEvent } from "./schemas.js";

export async function* parseBackendEventStream(
  stream: AsyncIterable<string>,
): AsyncIterable<TranscriptEvent> {
  let pending = "";
  for await (const chunk of stream) {
    pending += chunk;
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      yield parseTranscriptEvent(JSON.parse(payload));
    }
  }
  if (pending.trim()) {
    const line = pending.trim();
    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      if (payload && payload !== "[DONE]") {
        yield parseTranscriptEvent(JSON.parse(payload));
      }
    }
  }
}
