import { test } from 'node:test';

test('isolated long-running test fixture', async () => {
  await new Promise(resolve => setTimeout(resolve, 900));
});
