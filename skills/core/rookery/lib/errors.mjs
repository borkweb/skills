// errors.mjs — one error type for every rookery failure. Call sites throw with a string-literal code
// (`fail('claim_lost', ...)`) so the errors table in references/board-mapping.md can be checked against the source.
export class RookeryError extends Error {
  constructor(code, message, hint = null, exit = code === 'usage' ? 2 : 1) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.exit = exit;
  }
}

export const fail = (code, message, hint = null) => { throw new RookeryError(code, message, hint); };
export const usage = (message, hint = 'rookery <verb> --help') => { throw new RookeryError('usage', message, hint); };

// The plain-text and JSON renderings the CLI and the MCP server share.
export const errorText = (e) => `${e.code}: ${e.message}${e.hint ? `\nhint: ${e.hint}` : ''}`;
