INSERT INTO projects (id, name) VALUES ('kovach', 'Kovach') ON CONFLICT (id) DO NOTHING;
