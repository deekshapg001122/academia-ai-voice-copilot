import { TranscriptSegmentAccumulator } from "./accumulator.js";
import { syntheticAudioFixture, syntheticFixtureProvider } from "./fixtures.js";
import { transcribeAudioChunks } from "./orchestrator.js";

const accumulator = new TranscriptSegmentAccumulator();

for await (const event of transcribeAudioChunks(
  [syntheticAudioFixture],
  syntheticFixtureProvider,
  { language: "en-US" },
)) {
  accumulator.add(event);
  console.log(JSON.stringify(event));
}

accumulator.finish();
console.log(`Transcript from synthetic audio fixture: ${accumulator.getTranscript()}`);
