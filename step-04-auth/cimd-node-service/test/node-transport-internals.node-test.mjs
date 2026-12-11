import assert from "node:assert/strict";
import dns from "node:dns";
import https from "node:https";
import tls from "node:tls";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the official transport resolves once, pins IPs, preserves TLS hostname, and does not follow redirects", async () => {
  const originalLookup = dns.promises.lookup;
  const originalRequest = https.request;
  let lookupCount = 0;
  let requestCount = 0;
  let options;
  const addresses = [
    { address: "1.1.1.1", family: 4 },
    { address: "8.8.8.8", family: 4 },
  ];

  dns.promises.lookup = async () => {
    lookupCount += 1;
    return addresses;
  };
  https.request = (_url, requestOptions, callback) => {
    requestCount += 1;
    options = requestOptions;
    const request = new EventEmitter();
    request.end = () => {
      const incoming = Readable.from([Buffer.from("redirect body")]);
      Object.assign(incoming, {
        statusCode: 302,
        statusMessage: "Found",
        headers: { location: "https://attacker.example/next" },
      });
      queueMicrotask(() => callback(incoming));
    };
    request.destroy = () => {};
    return request;
  };
  syncBuiltinESMExports();

  try {
    const moduleUrl = new URL(import.meta.resolve("@better-auth/cimd/node"));
    moduleUrl.searchParams.set("security-test", String(Date.now()));
    const { fetchClientMetadataResource } = await import(moduleUrl.href);
    const response = await fetchClientMetadataResource(
      "https://chatgpt.com/oauth/client.json",
      { signal: AbortSignal.timeout(1_000), redirect: "manual" },
    );
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "https://attacker.example/next");
    assert.equal(requestCount, 1);
    assert.equal(lookupCount, 1);
    assert.equal(options.agent, false);
    assert.equal(options.servername, "chatgpt.com");

    const pinned = await new Promise((resolve, reject) => {
      options.lookup("chatgpt.com", { all: true }, (error, result) =>
        error ? reject(error) : resolve(result),
      );
    });
    assert.deepEqual(pinned, addresses);
  } finally {
    dns.promises.lookup = originalLookup;
    https.request = originalRequest;
    syncBuiltinESMExports();
  }
});

test("the official transport rejects a mixed public/private DNS answer before dialing", async () => {
  const originalLookup = dns.promises.lookup;
  const originalRequest = https.request;
  let dialCount = 0;
  dns.promises.lookup = async () => [
    { address: "1.1.1.1", family: 4 },
    { address: "127.0.0.1", family: 4 },
  ];
  https.request = () => {
    dialCount += 1;
    throw new Error("must not dial");
  };
  syncBuiltinESMExports();

  try {
    const moduleUrl = new URL(import.meta.resolve("@better-auth/cimd/node"));
    moduleUrl.searchParams.set("private-address-test", String(Date.now()));
    const { fetchClientMetadataResource } = await import(moduleUrl.href);
    await assert.rejects(
      fetchClientMetadataResource("https://chatgpt.com/oauth/client.json"),
      /public-routable/,
    );
    assert.equal(dialCount, 0);
  } finally {
    dns.promises.lookup = originalLookup;
    https.request = originalRequest;
    syncBuiltinESMExports();
  }
});

test("the official transport rejects a local TLS certificate for the wrong hostname", async () => {
  const originalLookup = dns.promises.lookup;
  const originalRequest = https.request;
  const directory = mkdtempSync(join(tmpdir(), "cimd-tls-mismatch-"));
  const keyPath = join(directory, "wrong-host-key.pem");
  const certPath = join(directory, "wrong-host-cert.pem");
  let server;

  try {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath,
      "-out", certPath,
      "-days", "1",
      "-subj", "/CN=wrong-host.invalid",
      "-addext", "subjectAltName=DNS:wrong-host.invalid",
      "-addext", "basicConstraints=critical,CA:TRUE",
    ], { stdio: "ignore" });
    const tlsKey = readFileSync(keyPath);
    const tlsCert = readFileSync(certPath);
    server = https.createServer({ key: tlsKey, cert: tlsCert }, (_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"keys":[]}');
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    dns.promises.lookup = async () => [{ address: "1.1.1.1", family: 4 }];
    https.request = (url, requestOptions, callback) => {
      const agent = new https.Agent({ keepAlive: false, ca: tlsCert });
      agent.createConnection = (options, connectCallback) => tls.connect({
        host: "127.0.0.1",
        port: address.port,
        servername: options.servername,
        ca: tlsCert,
        rejectUnauthorized: true,
      }, connectCallback);
      return originalRequest(url, { ...requestOptions, agent }, callback);
    };
    syncBuiltinESMExports();

    const moduleUrl = new URL(import.meta.resolve("@better-auth/cimd/node"));
    moduleUrl.searchParams.set("tls-hostname-mismatch", String(Date.now()));
    const { fetchClientMetadataResource } = await import(moduleUrl.href);
    await assert.rejects(
      fetchClientMetadataResource("https://chatgpt.com/oauth/client.json", {
        signal: AbortSignal.timeout(3_000),
      }),
      (error) => error?.code === "ERR_TLS_CERT_ALTNAME_INVALID",
    );
  } finally {
    dns.promises.lookup = originalLookup;
    https.request = originalRequest;
    syncBuiltinESMExports();
    if (server?.listening) {
      const closed = new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
      server.closeAllConnections();
      await closed;
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
