/**
 * The fields of a template document that can hold a secret, as `secrets` paths of a route
 * contract. A route that wraps the document adds the wrapping field as a prefix.
 */
export const exportSecretPaths = [
  'profiles[].providerConfigs[].env',
  'profiles[].providerConfigs[].options',
  'profiles[].providerConfigs[].description',
  'providerSettings[].env',
];

/** A template file and an import body can also hold options at the profile level. */
export const templateSecretPaths = [...exportSecretPaths, 'profiles[].options'];
