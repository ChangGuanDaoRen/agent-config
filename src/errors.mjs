export class ConfigError extends Error {
  constructor(code, message, details = undefined) {
    super(`${code}: ${message}`);
    this.name = 'ConfigError';
    this.code = code;
    this.details = details;
  }
}

export function assertConfig(condition, code, message, details) {
  if (!condition) throw new ConfigError(code, message, details);
}
