BEGIN;
CREATE TABLE "AdminAlertMonitor" (
  id integer PRIMARY KEY CHECK (id = 1),
  "checkedAt" timestamptz,
  "failureSince" timestamptz,
  "queueGraceUntil" timestamptz,
  "onecStatus" text NOT NULL DEFAULT 'unknown',
  "queueStatus" text NOT NULL DEFAULT 'unknown'
);
INSERT INTO "AdminAlertMonitor" (id) VALUES (1);

CREATE TABLE "AdminAlertIncident" (
  id serial PRIMARY KEY,
  trigger text NOT NULL CHECK (trigger IN ('onec_unavailable','order_export_stalled')),
  detail text NOT NULL,
  "openedAt" timestamptz NOT NULL,
  "resolvedAt" timestamptz,
  "suppressedBy" text CHECK ("suppressedBy" = 'onec_unavailable')
);
CREATE UNIQUE INDEX "AdminAlertIncident_open_trigger" ON "AdminAlertIncident" (trigger) WHERE "resolvedAt" IS NULL;
CREATE INDEX "AdminAlertIncident_openedAt_idx" ON "AdminAlertIncident" ("openedAt" DESC);

CREATE TABLE "AdminAlertPreference" (
  "userId" integer NOT NULL REFERENCES "User"(id) ON DELETE CASCADE,
  scope text NOT NULL CHECK (scope IN ('all','onec_unavailable','order_export_stalled')),
  mode text NOT NULL CHECK (mode IN ('disabled','snoozed')),
  "mutedUntil" timestamptz,
  PRIMARY KEY ("userId", scope),
  CHECK ((mode = 'snoozed') = ("mutedUntil" IS NOT NULL))
);
CREATE TABLE "AdminAlertDelivery" (
  "incidentId" integer NOT NULL REFERENCES "AdminAlertIncident"(id) ON DELETE CASCADE,
  "userId" integer NOT NULL REFERENCES "User"(id) ON DELETE CASCADE,
  "sentAt" timestamptz,
  "availableAt" timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  "leaseId" uuid,
  PRIMARY KEY ("incidentId", "userId")
);
CREATE INDEX "AdminAlertDelivery_pending" ON "AdminAlertDelivery" ("availableAt") WHERE "sentAt" IS NULL;
CREATE TABLE "AdminAlertOnecObservation" (
  target text PRIMARY KEY,
  outcome text,
  "observedAt" timestamptz,
  "probeAfter" timestamptz
);
COMMIT;
