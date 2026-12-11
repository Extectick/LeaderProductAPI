import { z } from 'zod';

const addressSnapshotSchema = z.object({
  guid: z.string().nullable(),
  name: z.string().nullable().optional(),
  fullAddress: z.string().min(1),
  city: z.string().nullable().optional(),
  street: z.string().nullable().optional(),
  house: z.string().nullable().optional(),
  comment: z.string().nullable().optional(),
  latitude: z.number().nullable().optional(),
  longitude: z.number().nullable().optional(),
  isActive: z.boolean().optional(),
});
export type OrderDeliveryAddressSnapshot = z.infer<typeof addressSnapshotSchema>;

export function readOrderDeliveryAddress(value: unknown): OrderDeliveryAddressSnapshot | null {
  const parsed = addressSnapshotSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function currentOrderAddressMatches(
  snapshot: OrderDeliveryAddressSnapshot | null,
  current: { guid: string | null; isActive: boolean; fullAddress?: string; staleGuids?: string[] },
) {
  return current.isActive !== false && (!snapshot?.guid || !current.staleGuids?.includes(snapshot.guid))
    && (!snapshot || !current.fullAddress || snapshot.fullAddress === current.fullAddress);
}
