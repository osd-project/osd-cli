/** Exercise the guard's connector/lookup callbacks without opening unit-test sockets. */
type ConnectOptions = { hostname: string; protocol: string };
type ConnectCallback = (error: Error | null, socket?: unknown) => void;
type Connect = (options: ConnectOptions, callback: ConnectCallback) => void;

export class Agent {
  constructor(readonly options: { connect: Connect }) {}
  async close(): Promise<void> {}
  async destroy(): Promise<void> {}
  dispatch(): never {
    throw new Error("dispatch is not exercised in mocked-undici tests");
  }
}

export class ProxyAgent {
  constructor(readonly options: unknown) {}
  async close(): Promise<void> {}
  async destroy(): Promise<void> {}
  dispatch(): never {
    throw new Error("ProxyAgent is not exercised in mocked-undici tests");
  }
}

export function buildConnector(options: {
  lookup: (hostname: string, options: { all: boolean }, callback: ConnectCallback) => void;
}): Connect {
  return (target, callback) => options.lookup(target.hostname, { all: true }, callback);
}

export async function fetch(url: URL, init: RequestInit & { dispatcher: unknown }): Promise<Response> {
  // The production dispatcher wraps the direct Agent and routes through
  // resolveProxyFor per request; the mock exercises the direct agent's
  // guarded connect callback (proxy routing is covered by real-socket
  // tests in guarded-fetch-proxy.test.ts).
  const wrapper = init.dispatcher as { direct?: Agent; options?: { connect: Connect } };
  const agent = wrapper.direct ?? (wrapper as { options: { connect: Connect } });
  await new Promise<void>((resolve, reject) => {
    agent.options.connect(
      { hostname: url.hostname, protocol: url.protocol },
      (error) => error ? reject(new Error("fetch failed", { cause: error })) : resolve(),
    );
  });
  return globalThis.fetch(url, init);
}
