/** Enabled only after KCC ID confirms the UAT provisioning response/retry contract. */
export const maybeProvisionKccWallet = async (token, profile) => {
    if (profile?.wallet_id || process.env.KCC_AUTO_PROVISION_WALLET !== 'true') return profile;
    const baseUrl = String(process.env.KCC_ID_BASE_URL || 'https://uat-auth.bigkpay.com').replace(/\/$/, '');
    const response = await fetch(`${baseUrl}/kccid/v1/provision-wallet`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
    });
    if (!response.ok) {
        const error = new Error(`KCC wallet provisioning failed (${response.status})`);
        error.status = response.status;
        throw error;
    }
    const infoResponse = await fetch(`${baseUrl}/kccid/v1/userinfo`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
    });
    if (!infoResponse.ok) throw new Error('KCC wallet provisioning could not be verified.');
    const info = await infoResponse.json();
    if (String(info.sub || '') !== String(profile.sub || '')) {
        throw new Error('KCC wallet provisioning returned a different user.');
    }
    return { ...profile, wallet_id: info.wallet_id || profile.wallet_id || null };
};
