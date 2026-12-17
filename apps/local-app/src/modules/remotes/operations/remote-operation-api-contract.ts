export const sshCredentialRequestPaths = [
  'ssh.password',
  'ssh.privateKey',
  'ssh.passphrase',
  'ssh.sudoPassword',
];

export const vmAccessRequestPaths = ['providerAuth', 'sshPublicKeys'];

// Host installation can copy the full configured registry URL into these diagnostics.
export const remoteOperationSecretPaths = [
  'details.install.tail',
  'details.checkWarnings[]',
  'details.cancelError.message',
  'steps[].error.message',
];
