import { z } from "zod";

export const SESSION_PLAN_MAX_ITEMS = 200;
export const SESSION_PLAN_ITEM_TEXT_MAX = 500;
export const SESSION_PLAN_ITEM_NOTES_MAX = 1000;
export const SESSION_PLAN_TITLE_MAX = 200;

export const sessionPlanItemStatusSchema = z.enum(["pending", "in_progress", "done", "blocked"]);
export type SessionPlanItemStatus = z.infer<typeof sessionPlanItemStatusSchema>;

export const sessionPlanItemSchema = z.strictObject({
  id: z.string().min(1).max(128),
  text: z.string().min(1).max(SESSION_PLAN_ITEM_TEXT_MAX),
  status: sessionPlanItemStatusSchema,
  notes: z.string().max(SESSION_PLAN_ITEM_NOTES_MAX).optional(),
});
export type SessionPlanItem = z.infer<typeof sessionPlanItemSchema>;

function validateUniqueItemIds(
  items: readonly SessionPlanItem[],
  context: z.RefinementCtx,
  path: (string | number)[] = ["items"],
): void {
  const seen = new Set<string>();
  for (const [index, item] of items.entries()) {
    if (seen.has(item.id)) {
      context.addIssue({
        code: "custom",
        message: `Duplicate plan item id ${item.id}`,
        path: [...path, index, "id"],
      });
    }
    seen.add(item.id);
  }
}

export const sessionPlanSchema = z
  .strictObject({
    sessionId: z.string().min(1),
    threadGeneration: z.number().int().positive(),
    revision: z.number().int().min(0),
    title: z.string().max(SESSION_PLAN_TITLE_MAX).optional(),
    items: z.array(sessionPlanItemSchema).max(SESSION_PLAN_MAX_ITEMS),
    updatedAt: z.string(),
    updatedBy: z.enum(["user", "kate"]),
  })
  .superRefine((plan, context) => validateUniqueItemIds(plan.items, context));
export type SessionPlan = z.infer<typeof sessionPlanSchema>;

export const sessionPlanReplaceRequestSchema = z
  .strictObject({
    expectedRevision: z.number().int().min(0),
    title: z.string().max(SESSION_PLAN_TITLE_MAX).optional(),
    items: z.array(sessionPlanItemSchema).max(SESSION_PLAN_MAX_ITEMS),
  })
  .superRefine((request, context) => validateUniqueItemIds(request.items, context, ["items"]));
export type SessionPlanReplaceRequest = z.infer<typeof sessionPlanReplaceRequestSchema>;
export const sessionPlanSetRequestSchema = sessionPlanReplaceRequestSchema;
export type SessionPlanSetRequest = SessionPlanReplaceRequest;

export const sessionPlanItemPatchRequestSchema = z
  .strictObject({
    expectedRevision: z.number().int().min(0),
    text: z.string().min(1).max(SESSION_PLAN_ITEM_TEXT_MAX).optional(),
    status: sessionPlanItemStatusSchema.optional(),
    notes: z.string().max(SESSION_PLAN_ITEM_NOTES_MAX).optional(),
    delete: z.literal(true).optional(),
  })
  .superRefine((patch, context) => {
    const hasEdit =
      patch.text !== undefined || patch.status !== undefined || patch.notes !== undefined;
    if (patch.delete === true && hasEdit) {
      context.addIssue({
        code: "custom",
        message: "A delete patch cannot also edit the item",
        path: ["delete"],
      });
    }
    if (patch.delete !== true && !hasEdit) {
      context.addIssue({
        code: "custom",
        message: "A patch must edit or delete the item",
        path: ["expectedRevision"],
      });
    }
  });
export type SessionPlanItemPatchRequest = z.infer<typeof sessionPlanItemPatchRequestSchema>;

export const sessionPlanToolOpSchema = z.union([
  z.strictObject({
    op: z.literal("add"),
    id: z.string().min(1).max(128).optional(),
    text: z.string().min(1).max(SESSION_PLAN_ITEM_TEXT_MAX),
    status: sessionPlanItemStatusSchema.optional(),
    notes: z.string().max(SESSION_PLAN_ITEM_NOTES_MAX).optional(),
  }),
  z
    .strictObject({
      op: z.literal("update"),
      id: z.string().min(1).max(128),
      text: z.string().min(1).max(SESSION_PLAN_ITEM_TEXT_MAX).optional(),
      status: sessionPlanItemStatusSchema.optional(),
      notes: z.string().max(SESSION_PLAN_ITEM_NOTES_MAX).optional(),
    })
    .superRefine((op, context) => {
      if (op.text === undefined && op.status === undefined && op.notes === undefined) {
        context.addIssue({
          code: "custom",
          message: "An update op must change text, status or notes",
          path: ["id"],
        });
      }
    }),
  z.strictObject({
    op: z.literal("remove"),
    id: z.string().min(1).max(128),
  }),
]);
export type SessionPlanToolOp = z.infer<typeof sessionPlanToolOpSchema>;

export const sessionPlanToolUpdateRequestSchema = z
  .strictObject({
    expectedRevision: z.number().int().min(0),
    title: z.string().max(SESSION_PLAN_TITLE_MAX).optional(),
    items: z.array(sessionPlanItemSchema).max(SESSION_PLAN_MAX_ITEMS).optional(),
    ops: z.array(sessionPlanToolOpSchema).max(SESSION_PLAN_MAX_ITEMS).optional(),
  })
  .superRefine((request, context) => {
    if ((request.items === undefined) === (request.ops === undefined)) {
      context.addIssue({
        code: "custom",
        message: "Provide exactly one of items or ops",
        path: [request.items === undefined ? "items" : "ops"],
      });
    }
    if (request.items) validateUniqueItemIds(request.items, context, ["items"]);
  });
export type SessionPlanToolUpdateRequest = z.infer<typeof sessionPlanToolUpdateRequestSchema>;

export const sessionPlanSuccessResultSchema = z.strictObject({
  ok: z.literal(true),
  plan: sessionPlanSchema,
});
export type SessionPlanSuccessResult = z.infer<typeof sessionPlanSuccessResultSchema>;

export const sessionPlanConflictResultSchema = z.strictObject({
  ok: z.literal(false),
  conflict: z.literal(true),
  current: sessionPlanSchema,
});
export type SessionPlanConflictResult = z.infer<typeof sessionPlanConflictResultSchema>;

export const sessionPlanItemNotFoundResultSchema = z.strictObject({
  ok: z.literal(false),
  conflict: z.literal(false),
  notFound: z.literal(true),
  current: sessionPlanSchema,
});
export type SessionPlanItemNotFoundResult = z.infer<typeof sessionPlanItemNotFoundResultSchema>;

export const sessionPlanMutationResultSchema = z.union([
  sessionPlanSuccessResultSchema,
  sessionPlanConflictResultSchema,
  sessionPlanItemNotFoundResultSchema,
]);
export type SessionPlanMutationResult = z.infer<typeof sessionPlanMutationResultSchema>;

export const sessionPlanConflictSchema = sessionPlanConflictResultSchema;
export const sessionPlanResultSchema = sessionPlanMutationResultSchema;

export const sessionPlanControlMessageSchema = z.strictObject({
  type: z.literal("session.plan"),
  sessionId: z.string().min(1),
  plan: sessionPlanSchema,
});
export type SessionPlanControlMessage = z.infer<typeof sessionPlanControlMessageSchema>;
