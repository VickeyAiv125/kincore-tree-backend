import {
    createCipheriv,
    createDecipheriv,
    createHash,
    randomBytes,
} from 'node:crypto';

export const TREE_WEBVIEW_CODE_TTL_SECONDS = 120;

export const createTreeWebviewCode = () => randomBytes(32).toString('base64url');

export const isValidTreeWebviewCode = (code) =>
    typeof code === 'string' && /^[A-Za-z0-9_-]{43}$/.test(code);

export const hashTreeWebviewCode = (code) =>
    createHash('sha256').update(code).digest('hex');

const encryptionKey = () => {
    const sourceSecret = process.env.TREE_WEBVIEW_AUTH_ENCRYPTION_KEY
        || process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!sourceSecret) {
        throw new Error('A server-side tree WebView encryption secret is required.');
    }
    return createHash('sha256')
        .update(`kincore-tree-webview-token:${sourceSecret}`)
        .digest();
};

export const encryptTreeWebviewToken = (token) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
    const ciphertext = Buffer.concat([
        cipher.update(String(token), 'utf8'),
        cipher.final(),
    ]);

    return {
        token_ciphertext: ciphertext.toString('base64'),
        token_iv: iv.toString('base64'),
        token_auth_tag: cipher.getAuthTag().toString('base64'),
    };
};

export const decryptTreeWebviewToken = ({
    token_ciphertext,
    token_iv,
    token_auth_tag,
}) => {
    const decipher = createDecipheriv(
        'aes-256-gcm',
        encryptionKey(),
        Buffer.from(token_iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(token_auth_tag, 'base64'));
    return Buffer.concat([
        decipher.update(Buffer.from(token_ciphertext, 'base64')),
        decipher.final(),
    ]).toString('utf8');
};
