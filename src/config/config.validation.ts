import Joi from "joi";
import { coreConfigSchemaFields } from "./config-core.schema";
import { commerceConfigSchemaFields } from "./config-commerce.schema";
import { integrationsConfigSchemaFields } from "./config-integrations.schema";

export const configValidationSchema = Joi.object({
  ...coreConfigSchemaFields,
  ...commerceConfigSchemaFields,
  ...integrationsConfigSchemaFields,
});

export function validateConfig(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const result = configValidationSchema.validate(config, {
    abortEarly: true,
    allowUnknown: true,
  });
  if (result.error) {
    throw new Error(`Config validation error: ${result.error.message}`);
  }
  return result.value as Record<string, unknown>;
}
