import { z } from 'zod';

export const sourceAddressVersionSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
export const latitudeSchema = z.number().min(-90).max(90).refine(value => value !== 0, 'Укажите широту адреса');
export const longitudeSchema = z.number().min(-180).max(180).refine(value => value !== 0, 'Укажите долготу адреса');
const coordinateDateSchema = z.string().datetime({ offset: true }).transform(value => new Date(value));
const legacyKeySchema = z.string().trim().min(1).max(1600);

export const validCoordinatePair = (point: { latitude?: number | null; longitude?: number | null }) => (
  point.latitude === undefined && point.longitude === undefined
  || point.latitude === null && point.longitude === null
  || typeof point.latitude === 'number' && typeof point.longitude === 'number'
);

const projection = z.object({
  guid: legacyKeySchema.optional(),
  addressId: z.uuid().transform(value => value.toLowerCase()).optional(),
  version: sourceAddressVersionSchema.optional(),
  locationVersion: sourceAddressVersionSchema.optional(),
  previousGuid: legacyKeySchema.optional(),
  legacyGuids: z.array(legacyKeySchema).optional(),
  coordinateKey: z.string().trim().min(1).max(128).nullable().optional(),
  coordinateSource: z.string().trim().min(1).max(80).nullable().optional(),
  coordinatesUpdatedAt: coordinateDateSchema.nullable().optional(),
  latitude: latitudeSchema.nullable().optional(),
  longitude: longitudeSchema.nullable().optional(),
  name: z.string().optional(),
  fullAddress: z.string().trim().min(1).max(1600),
  comment: z.string().max(1600).nullable().optional(),
  kindName: z.string().nullable().optional(),
  city: z.string().nullable().optional(),
  street: z.string().nullable().optional(),
  house: z.string().nullable().optional(),
  building: z.string().nullable().optional(),
  apartment: z.string().nullable().optional(),
  postcode: z.string().nullable().optional(),
  isDefault: z.boolean().optional(),
  isActive: z.boolean().optional(),
  sourceUpdatedAt: z.coerce.date().nullable().optional(),
  ownerGuid: z.uuid().transform(value => value.toLowerCase()).optional(),
  ownerType: z.enum(['partner', 'counterparty']).optional(),
});

export const deliveryAddressProjectionSchema = projection.refine(validCoordinatePair, {
  message: 'Широта и долгота должны передаваться вместе',
});

// Historical WMS registry rows can have one zero ordinate. That source did
// not provide a usable point, so keep any previously confirmed replica point.
export const deliveryAddressImportSchema = z.preprocess(value => {
  if (!value || typeof value !== 'object' || !('latitude' in value) || !('longitude' in value)) return value;
  const { latitude, longitude } = value;
  if (typeof latitude !== 'number' || typeof longitude !== 'number'
    || !Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || (latitude !== 0 && longitude !== 0)) return value;
  return { ...value, latitude: undefined, longitude: undefined, coordinatesUpdatedAt: undefined, coordinateSource: undefined };
}, deliveryAddressProjectionSchema);

export type DeliveryAddressProjection = z.infer<typeof deliveryAddressProjectionSchema>;
