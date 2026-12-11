ALTER TABLE "Counterparty"
  ADD COLUMN "deliveryAddressSnapshotVersion" BIGINT;

ALTER TABLE "DeliveryAddress"
  ADD COLUMN "latitude" DOUBLE PRECISION,
  ADD COLUMN "longitude" DOUBLE PRECISION,
  ADD COLUMN "coordinateKey" TEXT,
  ADD COLUMN "coordinateSource" TEXT,
  ADD COLUMN "coordinatesUpdatedAt" TIMESTAMP(3),
  ADD COLUMN "sourceOwnerGuid" TEXT,
  ADD COLUMN "sourceOwnerType" TEXT,
  ADD COLUMN "sourceAddressId" TEXT,
  ADD COLUMN "sourceAddressVersion" BIGINT,
  ADD COLUMN "sourceLocationVersion" BIGINT,
  ADD COLUMN "sourceSnapshotVersion" BIGINT,
  ADD COLUMN "legacyGuids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "staleGuids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD CONSTRAINT "DeliveryAddress_coordinates_pair"
    CHECK (("latitude" IS NULL AND "longitude" IS NULL) OR (
      "latitude" IS NOT NULL AND "longitude" IS NOT NULL
      AND "latitude" BETWEEN -90 AND 90 AND "longitude" BETWEEN -180 AND 180
      AND "latitude" <> 0 AND "longitude" <> 0
    ));

CREATE UNIQUE INDEX "DeliveryAddress_counterpartyId_sourceAddressId_key"
  ON "DeliveryAddress"("counterpartyId", "sourceAddressId");

ALTER TABLE "Order" ADD COLUMN "deliveryAddressSnapshot" JSONB;
CREATE INDEX "Order_deliveryAddressId_idx" ON "Order"("deliveryAddressId");

CREATE TABLE "DeliveryAddressOperation" (
  "id" TEXT NOT NULL,
  "userId" INTEGER NOT NULL,
  "counterpartyGuid" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL,
  "targetAddressId" TEXT,
  "changesLocation" BOOLEAN NOT NULL DEFAULT false,
  "request" JSONB,
  "result" JSONB,
  "state" TEXT NOT NULL DEFAULT 'pending',
  "attemptedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "DeliveryAddressOperation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DeliveryAddressOperation_action" CHECK ("action" IN ('create','update','delete')),
  CONSTRAINT "DeliveryAddressOperation_state" CHECK ("state" IN ('pending','applied','failed'))
);
CREATE INDEX "DeliveryAddressOperation_userId_counterpartyGuid_idx"
  ON "DeliveryAddressOperation"("userId","counterpartyGuid");
CREATE INDEX "DeliveryAddressOperation_targetAddressId_state_idx"
  ON "DeliveryAddressOperation"("targetAddressId","state");
