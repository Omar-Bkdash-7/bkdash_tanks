# Rotating database passwords

Some bkdash databases have passwords. Rotating them means changing the
database user password and updating every place that connects with it: secrets
store, deployment configs, and any runtime that has already connected.

This runbook covers a planned rotation without taking services down, and an
emergency rotation when a password may be compromised.

## Roles

- The database user whose password changes.
- The secret store or config that holds the password for deployments and
  runtime.
- The services/clients that connect with that password. Some of them keep
  connections open; those connections may continue to work for a while after
  the password changes, which is why rotation has two phases: change+update,
  then confirm, then retire the old credential.

## Before you rotate

1. Identify every consumer of the password: which services, which jobs, which
   CI/local dev overrides, which external tooling.
2. Identify where the password lives now: secret store, env, mounted secret,
   configmap, local `.env` overrides.
3. Decide the window. Planned rotation is staged; emergency rotation is fast and
   may force reconnects.

## Planned rotation

### 1. Prepare

- Make sure you can change the database password and update the secret store.
- Confirm you can roll back if a consumer fails to pick up the new password.
- If possible, schedule during a low-traffic window, though a staged rotation
  should not require downtime.

### 2. Change the database password

- Change the password in the database.
- Keep the old credential valid until all consumers are updated, unless this is
  an emergency rotation where the old credential must be killed immediately.

### 3. Update the secret store / config

- Put the new password where consumers read it.
- Do not remove the old secret until every consumer is confirmed on the new
  one, unless you are forcing a cutover.

### 4. Roll consumers

- Deploy or reload consumers so they pick up the new password.
- For long-lived connections, a password change may not take effect until the
  connection is closed and re-established. Plan for a rolling restart or
  reconnect if the driver pools connections and does not react to secret
  rotation automatically.
- Watch logs for auth failures. A wave of auth failures after the change means
  some consumer is still using the old password.

### 5. Confirm

- Confirm each consumer connects with the new password.
- Confirm the database logs show no unwanted auth failures.
- Only then retire the old password/credential.

## Emergency rotation

If the password may be compromised:

1. Change the database password immediately.
2. Revoke or invalidate the old credential as soon as the new one is in place
   for the critical consumers.
3. Force reconnect/reload of consumers so they stop using the old password.
4. Investigate what used the old credential and whether anything used it
   maliciously.
5. Record everything.

Do not delay rotating a suspected-compromised password to preserve overlap.

## If rotation breaks a consumer

- Find the consumer still failing to connect.
- Update it to the new secret.
- If a consumer cannot be updated quickly and the old credential is already
  revoked, restore access carefully: put the old credential back only if you
  are forcing a rollback, and treat that as a temporary measure until the
  consumer is fixed.

## Records to keep

- database and user;
- rotation time;
- consumers updated;
- how the secret was updated;
- any auth failures observed;
- when the old credential was retired.

## Related

- `docs/runbooks/rotate-jwt-keys.md`
- the secret store and database credential docs
- `docs/runbooks/failed-backup.md` — a backup job is just another consumer of
  the database credential.
