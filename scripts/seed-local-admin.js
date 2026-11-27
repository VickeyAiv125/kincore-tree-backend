import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';

dotenv.config();

if (process.env.NODE_ENV === 'production') {
    throw new Error('Local admin seed is disabled in production.');
}
if (process.env.LOCAL_DEV_SEED !== 'true') {
    throw new Error('Set LOCAL_DEV_SEED=true only after confirming SUPABASE_URL points to a new development project.');
}

const email = String(process.env.LOCAL_ADMIN_EMAIL || '').trim().toLowerCase();
const password = String(process.env.LOCAL_ADMIN_PASSWORD || '');
const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key || !email.includes('@') || password.length < 8) {
    throw new Error('Fill SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, LOCAL_ADMIN_EMAIL and LOCAL_ADMIN_PASSWORD (8+ characters) in backend/.env.');
}

const supabase = createClient(url, key, { auth: { persistSession: false } });
const { data: existing, error: lookupError } = await supabase.from('users').select('id').eq('email', email).maybeSingle();
if (lookupError) throw lookupError;

let userId = existing?.id;
if (userId) {
    throw new Error('This email already exists. Use a new LOCAL_ADMIN_EMAIL; existing account credentials and roles were not changed.');
} else {
    const { data, error } = await supabase.auth.admin.createUser({
        email, password, email_confirm: true,
        user_metadata: { first_name: 'Local', last_name: 'Admin', kincore_verified: true }
    });
    if (error) throw error;
    userId = data.user.id;
}

const { error: userError } = await supabase.from('users').upsert({
    id: userId, email, first_name: 'Local', last_name: 'Admin', status: 'active', is_verified: true
}, { onConflict: 'id' });
if (userError) throw userError;

const { error: roleError } = await supabase.from('admin_users').upsert({
    user_id: userId, email, role: 'business'
}, { onConflict: 'user_id' });
if (roleError) throw roleError;

console.log(`Local business admin ready: ${email}. Sign in at http://localhost:5173/`);
