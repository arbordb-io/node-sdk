/** Base class of every error this package throws itself (validation, protocol, transport). */
export class ArborError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ArborError";
  }
}

/** The server refused a request. `message` is truncated and stripped of control characters. */
export class ServerError extends ArborError {
  /** The request op code that failed. */
  readonly op: number;

  constructor(op: number, message: string) {
    super(`arbor: server error (op 0x${op.toString(16).padStart(2, "0")}): ${message}`);
    this.name = "ServerError";
    this.op = op;
    this.serverMessage = message;
  }

  /** The message the server sent. */
  readonly serverMessage: string;
}

/** A frame declared a payload larger than the protocol cap; the connection is dropped. */
export class FrameTooLargeError extends ArborError {
  constructor(declared: number, limit: number) {
    super(`arbor: frame payload exceeds the maximum: ${declared} bytes (limit ${limit})`);
    this.name = "FrameTooLargeError";
  }
}

/** The server does not support this prediction request version. Nothing is substituted. */
export class PredictShareUnsupportedError extends ArborError {
  constructor(detail?: string) {
    super(
      "arbor: this server does not support prediction version 3; nothing is substituted" +
        (detail ? `: ${detail}` : ""),
    );
    this.name = "PredictShareUnsupportedError";
  }
}

/** A learn request named no episode (0n). */
export class NoEpisodeError extends ArborError {
  constructor() {
    super("arbor: an episode id is required (0n was given)");
    this.name = "NoEpisodeError";
  }
}
