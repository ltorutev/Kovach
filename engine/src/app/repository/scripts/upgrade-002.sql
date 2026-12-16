-- Projects: every run and every cent of spend belongs to one project (the fitness app, Time Control...).
-- A label to split spend and traces, not tenant isolation: there are no permissions between projects.
CREATE TABLE projects (
  -- Slug, also used as the Phoenix project name and in runs/<project_id>/.
  id         text        PRIMARY KEY CHECK (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(id) <= 64),
  name       text        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO projects (id, name) VALUES ('fitness-app', 'Fitness app');

-- Every spend event recorded before this script came from the shoulder exercises task of the fitness app.
ALTER TABLE spend_events ADD COLUMN project_id text REFERENCES projects (id);
UPDATE spend_events SET project_id = 'fitness-app';
ALTER TABLE spend_events ALTER COLUMN project_id SET NOT NULL;

-- For the per-project breakdown ("what did the fitness app cost this month").
CREATE INDEX spend_events_project_occurred_at_idx ON spend_events (project_id, occurred_at);
