import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import tls from 'node:tls';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { isLoopbackHost, validateEmulatorEnvironment } from './firebase-emulator-policy.mjs';

const require = createRequire(import.meta.url);
const dgram = require('node:dgram');
const SERVICE_HOSTS = Object.freeze({
  auth: 'FIREBASE_AUTH_EMULATOR_HOST',
  firestore: 'FIRESTORE_EMULATOR_HOST',
  functions: 'FIREBASE_FUNCTIONS_EMULATOR_HOST',
  storage: 'FIREBASE_STORAGE_EMULATOR_HOST',
});
const required = String(process.env.STORE_OS_TEST_REQUIRED_SERVICES).split(',').map((x) => x.trim()).filter(Boolean);

function hostFromAddress(value) {
  return String(value ?? '').replace(/^\[|\]$/g, '');
}
function rejectRemote(host, channel) {
  if (host != null && !isLoopbackHost(hostFromAddress(host))) {
    throw new Error(`[firebase-emulator-guard] blocked non-loopback ${channel} to ${host}.`);
  }
}
function socketHost(args) {
  const first = args[0];
  if (typeof first === 'string') return first.startsWith('/') ? null : first;
  if (typeof first === 'number') return typeof args[1] === 'string' ? args[1] : '127.0.0.1';
  if (first && typeof first === 'object') return first.path ? null : first.host ?? first.hostname ?? '127.0.0.1';
  return null;
}
const guardedLookupMarker = Symbol('storeOsGuardedLookup');
function guardLookup(lookup, channel) {
  if (typeof lookup !== 'function') {
    throw new Error('[firebase-emulator-guard] custom lookup must be a callback function.');
  }
  if (lookup[guardedLookupMarker]) return lookup;
  const guarded = function (hostname, ...args) {
    rejectRemote(hostname, `${channel} lookup hostname`);
    const callbackIndex = args.findIndex((argument) => typeof argument === 'function');
    if (callbackIndex < 0) {
      throw new Error('[firebase-emulator-guard] lookup requires a callback so resolved addresses can be checked.');
    }
    const callback = args[callbackIndex];
    args[callbackIndex] = (error, ...results) => {
      if (error) return callback(error);
      try {
        const returnedAddresses = results[0];
        const addresses = Array.isArray(returnedAddresses) ? returnedAddresses : [returnedAddresses];
        for (const item of addresses) {
          const address = typeof item === 'string' ? item : item?.address;
          if (address != null) rejectRemote(address, `${channel} resolved address`);
        }
        callback(null, ...results);
      } catch (lookupError) {
        callback(lookupError);
      }
    };
    return lookup.call(this, hostname, ...args);
  };
  Object.defineProperty(guarded, guardedLookupMarker, { value: true });
  return guarded;
}
function guardOptions(options, channel) {
  if (!options || typeof options !== 'object' || options.path || options.socket
    || (options.port == null && options.host == null && options.hostname == null)) return options;
  return { ...options, lookup: guardLookup(options.lookup ?? dns.lookup, channel) };
}
function guardArguments(args, channel) {
  const guarded = [...args];
  if (guarded[0] && typeof guarded[0] === 'object' && !(guarded[0] instanceof URL)) {
    guarded[0] = guardOptions(guarded[0], channel);
  }
  if (guarded[1] && typeof guarded[1] === 'object' && !(guarded[1] instanceof URL)) {
    const target = guarded[0] instanceof URL ? guarded[0]
      : typeof guarded[0] === 'string' ? new URL(guarded[0], 'http://127.0.0.1') : null;
    const options = target && !guarded[1].path && !guarded[1].socket
      ? { hostname: target.hostname, port: target.port || (target.protocol === 'https:' ? 443 : 80), ...guarded[1] }
      : guarded[1];
    guarded[1] = guardOptions(options, channel);
  }
  return guarded;
}
function guardSocketArguments(args, channel) {
  if (args[0] && typeof args[0] === 'object') return guardArguments(args, channel);
  if (typeof args[0] === 'number') {
    const host = typeof args[1] === 'string' ? args[1] : 'localhost';
    const listener = typeof args[1] === 'function' ? args[1] : args[2];
    return [guardOptions({ port: args[0], host }, channel), ...(typeof listener === 'function' ? [listener] : [])];
  }
  return [...args];
}
function endpoint(value, variable) {
  const match = /^(.+):(\d{1,5})$/.exec(String(value ?? ''));
  if (!match) throw new Error(`[firebase-emulator-guard] ${variable} is invalid.`);
  return { host: hostFromAddress(match[1]), port: Number(match[2]) };
}

validateEmulatorEnvironment();

if (process.env.STORE_OS_TEST_CHECK_ONLY === '1') {
  await Promise.all(required.map((service) => {
    const variable = SERVICE_HOSTS[service];
    const { host, port } = endpoint(process.env[variable], variable);
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host, port });
      const timeout = setTimeout(() => socket.destroy(new Error('emulator connection timed out')), 2000);
      socket.once('connect', () => { clearTimeout(timeout); socket.destroy(); resolve(); });
      socket.once('error', (error) => {
        clearTimeout(timeout);
        reject(new Error(`[firebase-emulator-guard] ${service} emulator is unavailable at ${host}:${port}: ${error.message}`));
      });
    });
  }));
} else {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const guardedArgs = guardSocketArguments(args, 'socket');
    rejectRemote(socketHost(guardedArgs), 'socket');
    return connect.apply(this, guardedArgs);
  };
  const createConnection = net.createConnection;
  const guardedCreateConnection = function (...args) {
    const guardedArgs = guardSocketArguments(args, 'socket');
    rejectRemote(socketHost(guardedArgs), 'socket');
    return createConnection.apply(this, guardedArgs);
  };
  net.createConnection = guardedCreateConnection;
  net.connect = guardedCreateConnection;
  const tlsConnect = tls.connect;
  tls.connect = function guardedTlsConnect(...args) {
    const guardedArgs = guardArguments(args, 'TLS socket');
    rejectRemote(socketHost(guardedArgs), 'TLS socket');
    return tlsConnect.apply(this, guardedArgs);
  };

  for (const client of [http, https]) {
    const request = client.request;
    client.request = function guardedRequest(input, options, ...rest) {
      const target = typeof input === 'string' || input instanceof URL
        ? new URL(input, 'http://127.0.0.1').hostname
        : input?.hostname ?? input?.host ?? options?.hostname ?? options?.host ?? '127.0.0.1';
      rejectRemote(target, 'HTTP request');
      const guardedArgs = guardArguments([input, options, ...rest], 'HTTP request');
      return request.apply(this, guardedArgs);
    };
    const get = client.get;
    client.get = function guardedGet(...args) {
      const guardedArgs = guardArguments(args, 'HTTP request');
      rejectRemote(socketHost(guardedArgs), 'HTTP request');
      return get.apply(this, guardedArgs);
    };
  }

  const fetch = globalThis.fetch;
  globalThis.fetch = function guardedFetch(input, init) {
    let target;
    try { target = new URL(input instanceof Request ? input.url : input).hostname; }
    catch { return Promise.reject(new Error('[firebase-emulator-guard] fetch requires an absolute URL.')); }
    try { rejectRemote(target, 'fetch'); }
    catch (error) { return Promise.reject(error); }
    return fetch.call(this, input, init);
  };

  const lookup = dns.lookup;
  dns.lookup = function guardedLookup(host, ...args) {
    try { rejectRemote(host, 'DNS lookup'); }
    catch (error) {
      const callback = args.find((item) => typeof item === 'function');
      if (callback) { queueMicrotask(() => callback(error)); return; }
      throw error;
    }
    return lookup.call(this, host, ...args);
  };
  const lookupService = dns.lookupService;
  dns.lookupService = function guardedLookupService(address, port, callback) {
    try { rejectRemote(address, 'DNS lookupService'); }
    catch (error) { queueMicrotask(() => callback(error)); return; }
    return lookupService.call(this, address, port, callback);
  };
  const lookupServicePromise = dns.promises.lookupService;
  dns.promises.lookupService = async function guardedLookupServicePromise(address, port) {
    rejectRemote(address, 'DNS promises.lookupService');
    return lookupServicePromise.call(this, address, port);
  };

  dns.setServers = () => { throw new Error('[firebase-emulator-guard] custom DNS servers are forbidden.'); };
  for (const method of ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTlsa', 'resolveTxt', 'reverse']) {
    const original = dns[method];
    if (typeof original !== 'function') continue;
    dns[method] = function guardedResolve(host, ...args) {
      try { rejectRemote(host, `DNS ${method}`); }
      catch (error) {
        const callback = args.find((item) => typeof item === 'function');
        if (callback) { queueMicrotask(() => callback(error)); return; }
        throw error;
      }
      return original.call(this, host, ...args);
    };
    const originalPromise = dns.promises[method];
    if (typeof originalPromise === 'function') {
      dns.promises[method] = async function guardedPromiseResolve(host, ...args) {
        rejectRemote(host, `DNS promises.${method}`);
        return originalPromise.call(this, host, ...args);
      };
    }
  }

  const resolverMethods = ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTlsa', 'resolveTxt', 'reverse'];
  for (const Resolver of new Set([dns.Resolver, dns.promises.Resolver])) {
    if (typeof Resolver !== 'function') continue;
    for (const method of resolverMethods) {
      const original = Resolver.prototype[method];
      if (typeof original !== 'function') continue;
      Resolver.prototype[method] = function guardedResolverMethod(host, ...args) {
        try { rejectRemote(host, `DNS Resolver.${method}`); }
        catch (error) {
          const callback = args.find((item) => typeof item === 'function');
          if (callback) { queueMicrotask(() => callback(error)); return; }
          throw error;
        }
        return original.call(this, host, ...args);
      };
    }
  }

  const send = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function guardedDatagramSend(...args) {
    rejectRemote(args.at(-2), 'UDP');
    return send.apply(this, args);
  };
  syncBuiltinESMExports();
}
