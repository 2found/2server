import { configSchema,type Config } from "../application/config";
import { registerSecrets } from '../../../shared/infrastructure/redact';
import { referencedKeys } from '../../control/domain/secrets';
import { readData } from '../../../shared/infrastructure/serialization';
export async function readConfig(file: string): Promise<Config> {
  const config = configSchema.parse(await readData(file, JSON.parse));
  // A legacy local manifest takes its secrets from this process (.env).
  registerSecrets([...referencedKeys(config)].map(key => process.env[key] ?? ''));
  return config;
}
