import type { JsonSchemaType } from '@modelcontextprotocol/server';
import type { ZodTypeAny } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

interface WireSchemaOptions {
  pipeStrategy: 'input';
  postProcess(
    schema: Record<string, unknown> | undefined,
    definition: unknown,
    refs: { currentPath: string[] },
  ): Record<string, unknown>;
}

// Keep the converter's recursive draft-07 types on its side of the SDK boundary.
const convertSchema = zodToJsonSchema as unknown as (
  schema: ZodTypeAny,
  options: WireSchemaOptions,
) => JsonSchemaType;

export function toOperatorJsonSchema(schema: ZodTypeAny): JsonSchemaType {
  return convertSchema(schema, {
    pipeStrategy: 'input',
    postProcess(result, _definition, refs) {
      if (result === undefined) {
        throw new Error(`Cannot convert schema at ${refs.currentPath.join('/')}`);
      }
      if (result.additionalProperties === true) {
        result.additionalProperties = false;
      }
      return result;
    },
  });
}
