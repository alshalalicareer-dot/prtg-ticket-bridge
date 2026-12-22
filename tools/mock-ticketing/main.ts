import { API_PREFIX, createMockTicketingServer } from './mock-ticketing-server.ts';

// DEVELOPMENT ONLY. The default key is public and meaningless; it protects nothing.
const apiKey = process.env['MOCK_TICKETING_API_KEY'] ?? 'dev-ticketing-key';
const requestedPort = Number(process.env['MOCK_TICKETING_PORT'] ?? '9090');

const mock = createMockTicketingServer({
  apiKey,
  log: (line) => {
    process.stdout.write(`${new Date().toISOString()} ${line}\n`);
  },
});
const port = await mock.listen(requestedPort);
process.stdout.write(
  [
    `Mock ticketing API (development only) listening on http://127.0.0.1:${String(port)}${API_PREFIX}`,
    'Tickets live in memory and are lost on restart.',
    `Set BRIDGE_TICKETING_BASE_URL=http://127.0.0.1:${String(port)}${API_PREFIX}`,
    'and BRIDGE_TICKETING_API_KEY to the same value as MOCK_TICKETING_API_KEY.',
    '',
  ].join('\n'),
);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void mock.close().finally(() => process.exit(0));
  });
}
