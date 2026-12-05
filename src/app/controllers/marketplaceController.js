import { supabase } from '../../config/supabaseClient.js';
import { uploadFile, BUCKETS } from '../../config/storageClient.js';
import {
    canonicalListingCategory,
    sellerGroupLabel,
    validateListingInput,
} from '../utils/marketplaceRules.js';

const LISTING_COLUMNS = [
    'title', 'description', 'price', 'category', 'condition', 'location',
    'image_urls', 'is_negotiable', 'status', 'moderation_status',
    'family_moderation_status', 'moderation_note', 'family_space_id'
];

export const pickListingFields = (body = {}) => {
    const row = {};
    for (const key of LISTING_COLUMNS) {
        if (body[key] === undefined) continue;
        if (key === 'price') {
            const n = parseFloat(body[key]);
            row[key] = Number.isFinite(n) ? n : body[key];
            continue;
        }
        if (key === 'is_negotiable') {
            row[key] = body[key] === true || body[key] === 'true' || body[key] === '1';
            continue;
        }
        if (key === 'category' && body[key] !== '') {
            row[key] = canonicalListingCategory(body[key]);
            continue;
        }
        row[key] = body[key] === '' ? null : body[key];
    }
    return row;
};

const formatListings = async (listings = []) => {
    const familyIds = [...new Set(listings.map((listing) => listing.family_space_id).filter(Boolean))];
    const sellerIds = [...new Set(listings.map((listing) => listing.seller_id).filter(Boolean))];
    const membershipsByOwner = new Map();
    const branchNames = new Map();

    if (familyIds.length && sellerIds.length) {
        const { data: memberships, error: membershipError } = await supabase
            .from('family_memberships')
            .select('family_space_id,user_id,branch_id')
            .eq('status', 'active')
            .in('family_space_id', familyIds)
            .in('user_id', sellerIds);

        if (membershipError) throw membershipError;

        for (const membership of memberships || []) {
            membershipsByOwner.set(`${membership.family_space_id}:${membership.user_id}`, membership);
        }

        const branchIds = [...new Set((memberships || []).map((membership) => membership.branch_id).filter(Boolean))];
        if (branchIds.length) {
            const { data: branches, error: branchError } = await supabase
                .from('family_branches')
                .select('id,name,family_space_id')
                .in('id', branchIds);

            if (branchError) throw branchError;
            for (const branch of branches || []) branchNames.set(branch.id, branch);
        }
    }

    return listings.map((listing) => {
        const seller = listing.seller || {};
        const family = listing.family || {};
        const membership = membershipsByOwner.get(`${listing.family_space_id}:${listing.seller_id}`);
        const branch = membership?.branch_id ? branchNames.get(membership.branch_id) : null;
        const branchName = branch?.family_space_id === listing.family_space_id ? branch.name : null;
        const familyName = family.name || null;
        const sellerName = [seller.first_name, seller.last_name].filter(Boolean).join(' ').trim();

        return {
            id: listing.id,
            title: listing.title,
            price: listing.price,
            is_negotiable: listing.is_negotiable,
            category: listing.category,
            condition: listing.condition,
            location: listing.location,
            description: listing.description,
            image: listing.image_urls?.[0] || '',
            image_urls: listing.image_urls || [],
            seller_id: listing.seller_id,
            seller_name: sellerName || 'Unknown',
            seller_avatar: seller.avatar_url || '',
            seller_label: sellerGroupLabel(familyName, branchName),
            seller_family_name: familyName,
            seller_branch_name: branchName,
            status: listing.status,
            moderation_status: listing.moderation_status,
            family_moderation_status: listing.family_moderation_status,
            created_at: listing.created_at,
        };
    });
};

/**
 * List marketplace listings with search, category, and condition filters.
 * GET /api/marketplace?search=&category=&condition=&family_space_id=
 */
export const getListings = async (req, res) => {
    try {
        const { search, category, condition, family_space_id } = req.query;
        const userId = req.user?.id;

        let query = supabase
            .from('marketplace_listings')
            .select('*, seller:users!seller_id(id,first_name,last_name,avatar_url), family:family_spaces!family_space_id(id,name)')
            .neq('status', 'deleted')
            .order('created_at', { ascending: false });

        if (userId) {
            query = query.or(
                `and(status.eq.active,moderation_status.eq.approved,or(family_space_id.is.null,family_moderation_status.eq.approved)),seller_id.eq.${userId}`
            );
        } else {
            query = query
                .eq('status', 'active')
                .eq('moderation_status', 'approved')
                .or('family_space_id.is.null,family_moderation_status.eq.approved');
        }

        // If family context, filter by family space
        if (family_space_id) {
            query = query.eq('family_space_id', family_space_id);
        }

        if (category && category !== 'All') {
            const normalizedCategory = canonicalListingCategory(category);
            query = normalizedCategory === 'fashion'
                ? query.in('category', ['fashion', 'apparel', 'Fashion', 'Apparel'])
                : query.eq('category', normalizedCategory);
        }

        if (condition) {
            query = query.eq('condition', condition);
        }

        if (search) {
            query = query.or(`title.ilike.%${search}%,description.ilike.%${search}%`);
        }

        const { data, error } = await query;
        if (error) throw error;

        const formatted = await formatListings(data || []);

        res.json(formatted);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

/**
 * Get a single marketplace listing by ID.
 * GET /api/marketplace/:id
 */
export const getListing = async (req, res) => {
    try {
        const { id } = req.params;

        const { data, error } = await supabase
            .from('marketplace_listings')
            .select('*, seller:users!seller_id(id,first_name,last_name,avatar_url), family:family_spaces!family_space_id(id,name)')
            .eq('id', id)
            .maybeSingle();

        if (error) throw error;
        if (!data) return res.status(404).json({ error: 'Listing not found.' });
        const isSeller = req.user?.id && data.seller_id === req.user.id;
        const isPublished = data.status === 'active'
            && data.moderation_status === 'approved'
            && (!data.family_space_id || data.family_moderation_status === 'approved');
        if (data.status === 'deleted' || (!isSeller && !isPublished)) {
            return res.status(404).json({ error: 'Listing not found.' });
        }

        const [listing] = await formatListings([data]);
        res.json(listing);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

/** Public seller profile with only listings that have passed review. */
export const getSellerProfile = async (req, res) => {
    try {
        const { sellerId } = req.params;
        const { data: seller, error: sellerError } = await supabase
            .from('users')
            .select('id,first_name,last_name,avatar_url')
            .eq('id', sellerId)
            .maybeSingle();

        if (sellerError) throw sellerError;
        if (!seller) return res.status(404).json({ error: 'Seller not found.' });

        const { data: listings, error: listingError } = await supabase
            .from('marketplace_listings')
            .select('*, seller:users!seller_id(id,first_name,last_name,avatar_url), family:family_spaces!family_space_id(id,name)')
            .eq('seller_id', sellerId)
            .eq('status', 'active')
            .eq('moderation_status', 'approved')
            .or('family_space_id.is.null,family_moderation_status.eq.approved')
            .order('created_at', { ascending: false });

        if (listingError) throw listingError;

        const fullName = [seller.first_name, seller.last_name].filter(Boolean).join(' ').trim();
        res.json({
            seller: {
                id: seller.id,
                name: fullName || 'Member',
                avatar_url: seller.avatar_url || '',
            },
            listings: await formatListings(listings || []),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

/**
 * Create a new marketplace listing.
 * POST /api/marketplace  (multipart/form-data, images[] file upload)
 */
export const createListing = async (req, res) => {
    try {
        const { title, price, category, condition, location, description, is_negotiable, family_space_id } = req.body;
        const { user } = req;

        const fieldErrors = validateListingInput(req.body);
        if (Object.keys(fieldErrors).length) {
            return res.status(400).json({
                error: 'Listing details need attention.',
                code: 'VALIDATION_FAILED',
                field_errors: fieldErrors,
            });
        }

        const needsFamilyApproval = Boolean(family_space_id);
        if (needsFamilyApproval) {
            const { data: membership, error: membershipError } = await supabase
                .from('family_memberships')
                .select('id')
                .eq('family_space_id', family_space_id)
                .eq('user_id', user.id)
                .eq('status', 'active')
                .maybeSingle();

            if (membershipError) throw membershipError;
            if (!membership) {
                return res.status(403).json({ error: 'You must be an active family member to list an item for this family.' });
            }
        }

        // Upload all images
        let image_urls = [];
        if (req.files && req.files.length > 0) {
            for (const file of req.files) {
                const ext = file.originalname.split('.').pop().toLowerCase();
                const path = `marketplace/${user.id}-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;
                const url = await uploadFile(BUCKETS.MEDIA, path, file.buffer, file.mimetype);
                image_urls.push(url);
            }
        }

        const { data, error } = await supabase
            .from('marketplace_listings')
            .insert({
                seller_id: user.id,
                family_space_id: family_space_id || null,
                title,
                price: parseFloat(price),
                category: canonicalListingCategory(category),
                condition,
                location,
                description,
                is_negotiable: is_negotiable === 'true' || is_negotiable === true,
                image_urls,
                status: 'pending',
                moderation_status: 'pending',
                family_moderation_status: needsFamilyApproval ? 'pending' : 'approved',
            })
            .select()
            .single();

        if (error) throw error;
        res.status(201).json({
            message: needsFamilyApproval
                ? 'Listing submitted for family and marketplace review.'
                : 'Listing submitted for marketplace review.',
            data
        });
    } catch (err) {
        console.error('>>> [MARKETPLACE ERROR]', err);
        
        if (err.message?.includes('row-level security policy')) {
            return res.status(403).json({ 
                error: 'Row-level security policy violation.',
                details: 'The database rejected this insert. This usually means RLS is enabled on "marketplace_listings" but no policy allows this operation, or the service role key is missing/restricted.',
                suggestion: 'Please run the "migration_marketplace_fix.sql" script to set up correct RLS policies.'
            });
        }
        
        res.status(500).json({ error: err.message });
    }
};

/**
 * Update an existing listing. Only the seller can update.
 * PATCH /api/marketplace/:id
 */
export const updateListing = async (req, res) => {
    try {
        const { id } = req.params;
        const { user } = req;
        const fieldErrors = validateListingInput(req.body, { partial: true });
        if (Object.keys(fieldErrors).length) {
            return res.status(400).json({
                error: 'Listing details need attention.',
                code: 'VALIDATION_FAILED',
                field_errors: fieldErrors,
            });
        }
        const updates = pickListingFields(req.body);
        delete updates.status;
        delete updates.moderation_status;
        delete updates.family_moderation_status;
        delete updates.seller_id;
        delete updates.family_space_id;

        // Ensure only seller can update
        const { data: existing, error: fetchErr } = await supabase
            .from('marketplace_listings')
            .select('seller_id,family_space_id')
            .eq('id', id)
            .single();

        if (fetchErr) throw fetchErr;
        if (existing.seller_id !== user.id) {
            return res.status(403).json({ error: 'Only the seller can update this listing.' });
        }

        const updateData = {
            ...updates,
            status: 'pending',
            moderation_status: 'pending',
            family_moderation_status: existing.family_space_id ? 'pending' : 'approved',
            moderation_note: null,
            updated_at: new Date().toISOString(),
        };

        if (req.files && req.files.length > 0) {
            const imageUrls = [];
            for (const file of req.files) {
                const ext = file.originalname.split('.').pop().toLowerCase();
                const path = `marketplace/${user.id}-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;
                const url = await uploadFile(BUCKETS.MEDIA, path, file.buffer, file.mimetype);
                imageUrls.push(url);
            }
            updateData.image_urls = imageUrls;
        }

        const { data, error } = await supabase
            .from('marketplace_listings')
            .update(updateData)
            .eq('id', id)
            .select()
            .single();

        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

/**
 * Delete a listing (soft-delete by setting status = 'deleted').
 * DELETE /api/marketplace/:id
 */
export const deleteListing = async (req, res) => {
    try {
        const { id } = req.params;
        const { user } = req;

        const { data: existing, error: fetchErr } = await supabase
            .from('marketplace_listings')
            .select('seller_id')
            .eq('id', id)
            .single();

        if (fetchErr) throw fetchErr;
        if (existing.seller_id !== user.id) {
            return res.status(403).json({ error: 'Only the seller can delete this listing.' });
        }

        const { error } = await supabase
            .from('marketplace_listings')
            .update({ status: 'deleted' })
            .eq('id', id);

        if (error) throw error;
        res.json({ message: 'Listing deleted successfully.' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

/**
 * Get all listings by the logged-in user (My Listings).
 * GET /api/marketplace/my-listings
 */
export const getMyListings = async (req, res) => {
    try {
        const { user } = req;

        const { data, error } = await supabase
            .from('marketplace_listings')
            .select('*')
            .eq('seller_id', user.id)
            .neq('status', 'deleted')
            .order('created_at', { ascending: false });

        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

/**
 * Mark a listing as sold.
 * PATCH /api/marketplace/:id/mark-sold
 */
export const markSold = async (req, res) => {
    try {
        const { id } = req.params;
        const { user } = req;

        const { data: existing } = await supabase.from('marketplace_listings').select('seller_id').eq('id', id).single();
        if (existing.seller_id !== user.id) return res.status(403).json({ error: 'Unauthorized' });

        const { data, error } = await supabase
            .from('marketplace_listings')
            .update({ status: 'sold' })
            .eq('id', id)
            .select()
            .single();

        if (error) throw error;
        res.json({ message: 'Listing marked as sold.', listing: data });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

/**
 * Get Seller Dashboard Data (Overview, Products, Order History)
 * GET /api/marketplace/seller/dashboard
 */
export const getSellerDashboard = async (req, res) => {
    try {
        const { user } = req;

        // Fetch all listings by the seller (excluding deleted)
        const { data: listings, error } = await supabase
            .from('marketplace_listings')
            .select('*')
            .eq('seller_id', user.id)
            .neq('status', 'deleted')
            .order('created_at', { ascending: false });

        if (error) throw error;

        let activeProducts = [];
        let soldOrders = [];
        let totalRevenue = 0;

        listings.forEach(listing => {
            if (listing.status === 'sold') {
                soldOrders.push(listing);
                totalRevenue += (listing.price || 0);
            } else {
                activeProducts.push(listing);
            }
        });

        const totalOrders = soldOrders.length;
        const averageOrderValue = totalOrders > 0 ? (totalRevenue / totalOrders).toFixed(2) : 0;

        res.json({
            overview: {
                total_revenue: totalRevenue,
                total_orders: totalOrders,
                average_order_value: parseFloat(averageOrderValue)
            },
            products: activeProducts,
            orders: soldOrders
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};
