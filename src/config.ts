import { inspect } from "node:util";
import { isIP } from "node:net";
import type { ConnectionOptions } from "node:tls";
import { ArborError } from "./errors.js";

/** The marker shown in place of an API key. */
export const REDACTED_TOKEN = "arb_…redacted";

/** Default and bound for idle pooled connections. */
export const DEFAULT_MAX_CONNS = 10;

/** Bounds one dial plus handshake. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

/** Connection settings. TLS is on unless `plaintext` is set. */
export interface ConfigInit {
  /** `host:port`, e.g. `<slug>.instances.arbordb.io:7474`. IPv6 as `[::1]:7474`. */
  addr: string;
  /** The API key. Never printed by the config's `toString`, `toJSON` or `util.inspect`. */
  token?: string;
  /** The namespace every pooled connection is pinned to for its life. */
  namespace: string;
  /**
   * Sends the API key unencrypted; only for local development or a trusted private network.
   * Without it the client dials TLS and refuses a server that does not speak it.
   */
  plaintext?: boolean;
  /**
   * Disables verification of the server's certificate chain and host name, so anyone on the
   * network path can impersonate the server and read the API key. Not for production; prefer
   * `tls.ca`. An error together with `plaintext`.
   */
  insecureSkipVerify?: boolean;
  /**
   * Base TLS options (for example `ca`, `cert`, `key`). Copied before use; `minVersion` is raised
   * to TLS 1.2 if lower, `servername` defaults to the host of `addr`, and `rejectUnauthorized` is
   * set from `insecureSkipVerify`. An error together with `plaintext`.
   */
  tls?: ConnectionOptions;
  /** Maximum idle pooled connections (default 10). */
  maxConns?: number;
  /** Bounds one dial plus handshake (default 10000). */
  connectTimeoutMs?: number;
}

const secrets = new WeakMap<ClientConfig, { token: string; tls: ConnectionOptions | undefined }>();

/** Validated connection settings that keep the API key out of every string, JSON and inspect form. */
export class ClientConfig {
  readonly addr: string;
  readonly namespace: string;
  readonly plaintext: boolean;
  readonly insecureSkipVerify: boolean;
  readonly maxConns: number;
  readonly connectTimeoutMs: number;

  constructor(init: ConfigInit) {
    if (init.plaintext && init.insecureSkipVerify) {
      throw new ArborError(
        "arbor: plaintext and insecureSkipVerify are contradictory: plaintext has no certificate to verify",
      );
    }
    if (init.plaintext && init.tls !== undefined) {
      throw new ArborError("arbor: plaintext and tls are contradictory: plaintext does not use TLS");
    }
    this.addr = init.addr;
    this.namespace = init.namespace;
    this.plaintext = init.plaintext === true;
    this.insecureSkipVerify = init.insecureSkipVerify === true;
    this.maxConns = init.maxConns !== undefined && init.maxConns > 0 ? Math.floor(init.maxConns) : DEFAULT_MAX_CONNS;
    this.connectTimeoutMs =
      init.connectTimeoutMs !== undefined && init.connectTimeoutMs > 0
        ? init.connectTimeoutMs
        : DEFAULT_CONNECT_TIMEOUT_MS;
    secrets.set(this, { token: init.token ?? "", tls: init.tls });
    parseAddr(this.addr);
  }

  #tokenShown(): string {
    return secrets.get(this)?.token ? REDACTED_TOKEN : "";
  }

  /** The config with the token redacted. */
  toString(): string {
    return (
      `ClientConfig{addr:${JSON.stringify(this.addr)} token:${JSON.stringify(this.#tokenShown())} ` +
      `namespace:${JSON.stringify(this.namespace)} plaintext:${this.plaintext} ` +
      `insecureSkipVerify:${this.insecureSkipVerify} maxConns:${this.maxConns}}`
    );
  }

  /** The config with the token redacted. */
  toJSON(): Record<string, unknown> {
    return {
      addr: this.addr,
      token: this.#tokenShown(),
      namespace: this.namespace,
      plaintext: this.plaintext,
      insecureSkipVerify: this.insecureSkipVerify,
      maxConns: this.maxConns,
      connectTimeoutMs: this.connectTimeoutMs,
    };
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

/** The token and TLS options of a config; not part of the public API. */
export function configSecrets(c: ClientConfig): { token: string; tls: ConnectionOptions | undefined } {
  return secrets.get(c) as { token: string; tls: ConnectionOptions | undefined };
}

/** Splits `host:port`; accepts `[v6]:port`. */
export function parseAddr(addr: string): { host: string; port: number } {
  let host: string;
  let portText: string;
  if (addr.startsWith("[")) {
    const end = addr.indexOf("]");
    if (end < 0 || addr[end + 1] !== ":") throw new ArborError(`arbor: invalid addr "${addr}", want host:port`);
    host = addr.slice(1, end);
    portText = addr.slice(end + 2);
  } else {
    const i = addr.lastIndexOf(":");
    if (i < 0) throw new ArborError(`arbor: invalid addr "${addr}", want host:port`);
    host = addr.slice(0, i);
    portText = addr.slice(i + 1);
  }
  const port = Number(portText);
  if (host === "" || !/^\d+$/.test(portText) || port < 1 || port > 65535) {
    throw new ArborError(`arbor: invalid addr "${addr}", want host:port`);
  }
  return { host, port };
}

/** Builds the TLS options for dialing the config's address. The caller's `tls` object is not modified. */
export function buildTlsOptions(c: ClientConfig): ConnectionOptions {
  const base = configSecrets(c).tls ?? {};
  const { host, port } = parseAddr(c.addr);
  const opts: ConnectionOptions = { ...base, host, port };
  if (opts.minVersion === undefined || opts.minVersion === "TLSv1" || opts.minVersion === "TLSv1.1") {
    opts.minVersion = "TLSv1.2";
  }
  if (!opts.servername && isIP(host) === 0) opts.servername = host;
  opts.rejectUnauthorized = !c.insecureSkipVerify;
  return opts;
}
