import { z } from "zod";

const TimestampMsSchema = z.number().int().nonnegative().safe();

export const TranscriptLanguageSchema = z
  .string()
  .regex(
    /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/,
    "Expected a BCP-47-style language tag such as en or en-US.",
  );

export const TranscriptSegmentSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    text: z
      .string()
      .max(8_000)
      .refine((text) => text.trim().length > 0, "Text must not be empty."),
    startMs: TimestampMsSchema,
    endMs: TimestampMsSchema,
    confidence: z.number().finite().min(0).max(1).nullable(),
  })
  .strict()
  .superRefine((segment, context) => {
    if (segment.endMs <= segment.startMs) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endMs"],
        message: "Must be greater than startMs.",
      });
    }
  });

export const ProviderTranscriptSegmentSchema = TranscriptSegmentSchema.extend({
  isFinal: z.boolean(),
}).strict();

export const TranscriptErrorSchema = z
  .object({
    code: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/),
    message: z.string().trim().min(1).max(1_000),
    retryable: z.boolean(),
  })
  .strict();

const TranscriptEventBaseSchema = z.object({
  timestampMs: TimestampMsSchema,
  language: TranscriptLanguageSchema.nullable(),
  sessionId: z.string().trim().min(1).max(128).optional(),
  revision: z.number().int().min(1).safe().optional(),
});

export const TranscriptEventSchema = z.discriminatedUnion("type", [
  TranscriptEventBaseSchema.extend({
    type: z.literal("segment"),
    isFinal: z.boolean(),
    segment: TranscriptSegmentSchema,
  }).strict(),
  TranscriptEventBaseSchema.extend({
    type: z.literal("complete"),
  }).strict(),
  TranscriptEventBaseSchema.extend({
    type: z.literal("error"),
    error: TranscriptErrorSchema,
  }).strict(),
]);

export type TranscriptLanguage = z.infer<typeof TranscriptLanguageSchema>;
export type TranscriptSegment = z.infer<typeof TranscriptSegmentSchema>;
export type ProviderTranscriptSegment = z.infer<typeof ProviderTranscriptSegmentSchema>;
export type TranscriptError = z.infer<typeof TranscriptErrorSchema>;
export type TranscriptEvent = z.infer<typeof TranscriptEventSchema>;
export type TranscriptSegmentEvent = Extract<TranscriptEvent, { type: "segment" }>;

export class TranscriptValidationError extends Error {
  readonly issues: readonly z.ZodIssue[];

  constructor(schemaName: string, issues: readonly z.ZodIssue[]) {
    const details = issues
      .map((issue) => `${issue.path.length ? issue.path.join(".") : "payload"}: ${issue.message}`)
      .join("; ");
    super(`${schemaName} validation failed: ${details}`);
    this.name = "TranscriptValidationError";
    this.issues = issues;
  }
}

function parseSchema<T>(schema: z.ZodType<T>, schemaName: string, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new TranscriptValidationError(schemaName, result.error.issues);
  }
  return result.data;
}

export function parseTranscriptSegment(input: unknown): TranscriptSegment {
  return parseSchema(TranscriptSegmentSchema, "TranscriptSegment", input);
}

export function parseTranscriptEvent(input: unknown): TranscriptEvent {
  return parseSchema(TranscriptEventSchema, "TranscriptEvent", input);
}
