import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createTreeWebviewCode,
    decryptTreeWebviewToken,
    encryptTreeWebviewToken,
    hashTreeWebviewCode,
    isValidTreeWebviewCode,
} from './treeWebviewAuth.js';

test('tree WebView handoff codes are random URL-safe one-time values', () => {
    const first = createTreeWebviewCode();
    const second = createTreeWebviewCode();

    assert.equal(isValidTreeWebviewCode(first), true);
    assert.equal(first.length, 43);
    assert.notEqual(first, second);
    assert.notEqual(hashTreeWebviewCode(first), first);
    assert.equal(isValidTreeWebviewCode('not-a-code'), false);
});

test('tree WebView access tokens are encrypted and authenticated at rest', () => {
    const previousSecret = process.env.SUPABASE_SERVICE_ROLE_KEY;
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';

    try {
        const token = 'a-test-supabase-access-token';
        const encrypted = encryptTreeWebviewToken(token);

        assert.notEqual(encrypted.token_ciphertext, Buffer.from(token).toString('base64'));
        assert.equal(decryptTreeWebviewToken(encrypted), token);
        assert.throws(() => decryptTreeWebviewToken({
            ...encrypted,
            token_ciphertext: Buffer.from('tampered').toString('base64'),
        }));
    } finally {
        if (previousSecret === undefined) {
            delete process.env.SUPABASE_SERVICE_ROLE_KEY;
        } else {
            process.env.SUPABASE_SERVICE_ROLE_KEY = previousSecret;
        }
    }
});
