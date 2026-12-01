// Checks every Chat v2 document this package sends against a running backend's schema.
//
//   pnpm build && pnpm check:schema http://localhost:8000/graphql
//
// The documents and their TypeScript types are written by hand (src/chat-v2.operations.ts), so run
// this after a backend schema change, and before a release.
import { buildClientSchema, getIntrospectionQuery, parse, validate } from 'graphql';

import { CHAT_V2_OPERATIONS } from '../dist/chat-v2.operations.js';

const url = process.argv[2];

if (!url) {
    console.error('Usage: pnpm check:schema <graphql url>');
    process.exit(2);
}

const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'apollo-require-preflight': 'true' },
    body: JSON.stringify({ query: getIntrospectionQuery(), operationName: 'IntrospectionQuery' }),
});
const { data, errors } = await response.json();

if (!data) {
    console.error('Introspection failed:', errors ?? response.status);
    process.exit(1);
}

const schema = buildClientSchema(data);
let failed = 0;

for (const operation of CHAT_V2_OPERATIONS) {
    const problems = validate(schema, parse(operation.query));

    if (problems.length > 0) {
        failed += 1;
        console.error(`✗ ${operation.name}`);
        problems.forEach(problem => console.error(`    ${problem.message}`));
    }
    else {
        console.log(`✓ ${operation.name}`);
    }
}

process.exit(failed > 0 ? 1 : 0);
