ALTER TABLE "modelProviders" ADD COLUMN "apiKey" text;
ALTER TABLE "modelProviders" ADD COLUMN "anthropicUrl" text;
ALTER TABLE "modelProviders" ADD COLUMN "openaiUrl" text;
ALTER TABLE "modelProviders" ADD COLUMN "isSupportResponsesApi" boolean DEFAULT false;
ALTER TABLE "modelProviders" ADD COLUMN "models" jsonb;

ALTER TABLE "agents" ADD COLUMN "modelId" text;
ALTER TABLE "agents" ADD COLUMN "modelApi" text;
ALTER TABLE "agents" ADD COLUMN "reasoningEffort" text;

UPDATE "modelProviders"
SET
  "apiKey" = coalesce(
    nullif(trim("env"->>'ANTHROPIC_AUTH_TOKEN'), ''),
    nullif(trim("env"->>'ANTHROPIC_API_KEY'), ''),
    nullif(trim("env"->>'OPENAI_API_KEY'), '')
  ),
  "anthropicUrl" = nullif(trim("env"->>'ANTHROPIC_BASE_URL'), ''),
  "openaiUrl" = nullif(trim("env"->>'OPENAI_BASE_URL'), ''),
  "isSupportResponsesApi" = EXISTS (
    SELECT 1
    FROM "agents"
    WHERE "agents"."providerId" = "modelProviders"."id"
      AND "agents"."runtimeType" = 'codex'
  ),
  "models" = coalesce(
    (
      SELECT jsonb_agg(jsonb_build_object('id', model."id") ORDER BY model."firstOrder")
      FROM (
        SELECT "id", min("order") AS "firstOrder"
        FROM (
          VALUES
            (nullif(trim("env"->>'ANTHROPIC_MODEL'), ''), 1),
            (nullif(trim("env"->>'OPENAI_MODEL'), ''), 2)
        ) AS valueset("id", "order")
        WHERE "id" IS NOT NULL
        GROUP BY "id"
      ) AS model
    ),
    '[]'::jsonb
  );

UPDATE "agents"
SET
  "builtinModel" = '',
  "modelApi" = CASE
    WHEN "agents"."runtimeType" = 'codex' THEN 'openai.responses'
    WHEN "agents"."runtimeType" IN ('claude') THEN 'anthropic.messages'
    WHEN "agents"."runtimeType" IN ('codebuddy') THEN 'openai.chat'
    WHEN nullif(trim("modelProviders"."env"->>'ANTHROPIC_AUTH_TOKEN'), '') IS NOT NULL
      OR nullif(trim("modelProviders"."env"->>'ANTHROPIC_API_KEY'), '') IS NOT NULL
      THEN 'anthropic.messages'
    ELSE 'openai.chat'
  END,
  "modelId" = CASE
    WHEN "agents"."runtimeType" IN ('codex', 'codebuddy')
      THEN nullif(trim("modelProviders"."env"->>'OPENAI_MODEL'), '')
    WHEN "agents"."runtimeType" = 'claude'
      THEN nullif(trim("modelProviders"."env"->>'ANTHROPIC_MODEL'), '')
    WHEN nullif(trim("modelProviders"."env"->>'ANTHROPIC_AUTH_TOKEN'), '') IS NOT NULL
      OR nullif(trim("modelProviders"."env"->>'ANTHROPIC_API_KEY'), '') IS NOT NULL
      THEN nullif(trim("modelProviders"."env"->>'ANTHROPIC_MODEL'), '')
    ELSE nullif(trim("modelProviders"."env"->>'OPENAI_MODEL'), '')
  END,
  "reasoningEffort" = CASE
    WHEN "agents"."runtimeType" = 'codex'
      THEN nullif(trim("modelProviders"."env"->>'OPENAI_MODEL_REASONING_EFFORT'), '')
    ELSE NULL
  END
FROM "modelProviders"
WHERE "agents"."providerId" = "modelProviders"."id";

ALTER TABLE "modelProviders" ALTER COLUMN "apiKey" SET NOT NULL;
ALTER TABLE "modelProviders" ALTER COLUMN "isSupportResponsesApi" SET NOT NULL;
ALTER TABLE "modelProviders" ALTER COLUMN "models" SET NOT NULL;

ALTER TABLE "modelProviders" ADD CONSTRAINT "modelProviders_apiKey_nonempty"
  CHECK (length(trim("apiKey")) > 0);
ALTER TABLE "modelProviders" ADD CONSTRAINT "modelProviders_url"
  CHECK (nullif(trim("anthropicUrl"), '') IS NOT NULL OR nullif(trim("openaiUrl"), '') IS NOT NULL);
ALTER TABLE "modelProviders" ADD CONSTRAINT "modelProviders_responsesApi"
  CHECK (NOT "isSupportResponsesApi" OR nullif(trim("openaiUrl"), '') IS NOT NULL);
ALTER TABLE "modelProviders" ADD CONSTRAINT "modelProviders_models"
  CHECK (jsonb_typeof("models") = 'array');

ALTER TABLE "agents" ADD CONSTRAINT "agents_modelApi"
  CHECK ("modelApi" IS NULL OR "modelApi" IN ('anthropic.messages', 'openai.chat', 'openai.responses'));
ALTER TABLE "agents" ADD CONSTRAINT "agents_modelSource"
  CHECK (
    ("providerId" IS NULL AND "modelId" IS NULL AND "modelApi" IS NULL)
    OR
    ("providerId" IS NOT NULL AND "builtinModel" = '' AND "modelApi" IS NOT NULL)
  );

ALTER TABLE "modelProviders" DROP COLUMN "env";
