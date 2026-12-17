import type { JsonSchemaType, JsonSchemaValidator } from '@modelcontextprotocol/server';

// Load before AppModule. Each app builds its own OperationCatalog, but its
// wire schemas usually repeat. Only the compiled functions live for the spec.
jest.mock('@modelcontextprotocol/server/validators/ajv', () => {
  const sdk = jest.requireActual<typeof import('@modelcontextprotocol/server/validators/ajv')>(
    '@modelcontextprotocol/server/validators/ajv',
  );
  const compiled = new Map<string, JsonSchemaValidator<unknown>>();

  class CachedValidator extends sdk.AjvJsonSchemaValidator {
    private readonly useDefaults: boolean;

    constructor(...args: ConstructorParameters<typeof sdk.AjvJsonSchemaValidator>) {
      super(...args);
      this.useDefaults = args[0] === undefined;
    }

    override getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
      if (!this.useDefaults) return super.getValidator<T>(schema);
      const key = JSON.stringify(schema);
      let validate = compiled.get(key);
      if (!validate) {
        validate = super.getValidator(schema);
        compiled.set(key, validate);
      }
      return validate as JsonSchemaValidator<T>;
    }
  }

  return { ...sdk, AjvJsonSchemaValidator: CachedValidator };
});
