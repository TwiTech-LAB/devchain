import { isSecretName } from './code-secret-names';

// A pure name check: a unit table covers each list entry without building repositories.
describe('isSecretName', () => {
  it.each([
    '.env',
    '.ENV',
    '.env.local',
    '.env.production',
    'prod.env',
    '.envrc',
    'server.pem',
    'tls.KEY',
    'cert.p12',
    'cert.pfx',
    'store.jks',
    'app.keystore',
    'vault.kdbx',
    'putty.ppk',
    'office.ovpn',
    'id_rsa',
    'id_dsa',
    'id_ecdsa_sk',
    'id_ed25519',
    '.npmrc',
    '.netrc',
    '_netrc',
    '.pypirc',
    '.pgpass',
    '.my.cnf',
    '.git-credentials',
    '.htpasswd',
    '.vault-token',
    'credentials.json',
    'credentials.yml.enc',
    'secrets.yml',
    'secrets.yaml',
    'secrets.json',
    'gcp-service-account-prod.json',
    'my_service_account.json',
    'kubeconfig',
    'dev-kubeconfig.yaml',
    'terraform.tfstate',
    'terraform.tfstate.backup',
    'prod.tfvars',
    'prod.tfvars.json',
    '.ssh',
    '.aws',
    '.gnupg',
    '.kube',
    '.docker',
  ])('denies %s', (name) => {
    expect(isSecretName(name)).toBe(true);
  });

  it.each([
    '.env.example',
    '.env.local.sample',
    '.env.template',
    '.env.schema',
    'app.env.dist',
    'id_rsa.pub',
    'id_ed25519.PUB',
    'environment.ts',
    'keys.ts',
    'service-account.md',
    'secrets.ts',
    'docker-compose.yml',
    'Dockerfile',
    'README.md',
  ])('allows %s', (name) => {
    expect(isSecretName(name)).toBe(false);
  });
});
