
export const LOOPBACK_CHROMIUM_ARGS = Object.freeze([
  '--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE localhost,EXCLUDE 127.0.0.1,EXCLUDE ::1',
  '--disable-quic',
]);
