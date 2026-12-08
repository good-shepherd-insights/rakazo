-- Thinking levels follow Mastra's set, which has no "minimal": stored "minimal" becomes "low".
UPDATE "bots" SET "thinkingLevel" = 'low' WHERE "thinkingLevel" = 'minimal';
UPDATE "routines" SET "thinkingLevel" = 'low' WHERE "thinkingLevel" = 'minimal';
UPDATE "runs" SET "thinkingLevel" = 'low' WHERE "thinkingLevel" = 'minimal';
UPDATE "space_model_preferences" SET "thinkingLevel" = 'low' WHERE "thinkingLevel" = 'minimal';
UPDATE "space_model_role_choices" SET "thinkingLevel" = 'low' WHERE "thinkingLevel" = 'minimal';
UPDATE "steering_messages" SET "thinkingLevel" = 'low' WHERE "thinkingLevel" = 'minimal';
UPDATE "user_model_preferences" SET "thinkingLevel" = 'low' WHERE "thinkingLevel" = 'minimal';
UPDATE "user_model_role_choices" SET "thinkingLevel" = 'low' WHERE "thinkingLevel" = 'minimal';
