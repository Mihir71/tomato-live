-- Only people who sign in with a password have these. Test users from /api/eval/actors get a token directly.
ALTER TABLE users
  ADD COLUMN email         text UNIQUE,
  ADD COLUMN password_hash text,
  ADD CONSTRAINT users_login_complete CHECK ((email IS NULL) = (password_hash IS NULL));
