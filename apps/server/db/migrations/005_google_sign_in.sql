-- Google's permanent id for a person (the `sub` claim). Their email address can change; this cannot.
ALTER TABLE users ADD COLUMN google_sub text UNIQUE;
