-- Additive TREE-07 metadata. Existing columns and relationship strings remain intact.
ALTER TABLE public.persons
    ADD COLUMN IF NOT EXISTS life_status TEXT,
    ADD COLUMN IF NOT EXISTS date_of_birth_precision TEXT,
    ADD COLUMN IF NOT EXISTS date_of_birth_approximate BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE public.person_relations
    ADD COLUMN IF NOT EXISTS relationship_role TEXT,
    ADD COLUMN IF NOT EXISTS relationship_kind TEXT,
    ADD COLUMN IF NOT EXISTS relationship_label TEXT,
    ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'user_reported';

ALTER TABLE public.person_relationships
    ADD COLUMN IF NOT EXISTS relationship_role TEXT,
    ADD COLUMN IF NOT EXISTS relationship_kind TEXT,
    ADD COLUMN IF NOT EXISTS relationship_label TEXT,
    ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'user_reported';

CREATE INDEX IF NOT EXISTS idx_person_relations_pair_type
    ON public.person_relations (person_id_1, person_id_2, relation_type);

CREATE INDEX IF NOT EXISTS idx_person_relationships_pair_type
    ON public.person_relationships (person_id, related_person_id, relationship_type);
