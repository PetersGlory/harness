ALTER TABLE modes ADD COLUMN instructions LONGTEXT NULL;
ALTER TABLE modes ADD COLUMN enabled TINYINT(1) NOT NULL DEFAULT 1;
DELETE FROM modes
WHERE (name = 'Ask' AND description = 'Answer questions without taking actions')
   OR (name = 'Act' AND description = 'Plan and perform desktop actions');
