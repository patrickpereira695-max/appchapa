# Security Specification: CONTROLE DE CHAPAS

## Data Invariants
1. Every document ID in `cargas`, `pedidos`, `chapas`, `lancamentos_chapas`, `importacoes`, `historico_alteracoes`, `configuracoes`, and `users` must match `^[a-zA-Z0-9_-]+$` and be <= 128 characters.
2. Only verified (`email_verified == true`) and active (`users/{uid}.ativo == true`) users can read operational collections (`cargas`, `pedidos`, `chapas`, `lancamentos_chapas`, `importacoes`, `historico_alteracoes`, `configuracoes`).
3. Only active users with `permissao` in `['ADMIN', 'GESTOR', 'OPERADOR']` can create or update operational records (`VISUALIZADOR` is read-only).
4. A regular user registering in `users/{uid}` can only set `permissao == 'OPERADOR'` and `ativo == true` (except the bootstrapped admin email `analistapatrick38@gmail.com`), and cannot escalate their own role or active status on update.
5. Every `ownerUid` and `criadoEm` field is immutable after creation; `criadoEm` on create and `atualizadoEm` on create/update must equal `request.time`.
6. Audit logs (`historico_alteracoes` and `importacoes`) are append-only (`allow update, delete: if false` for `historico_alteracoes`).
7. PII in `users/{uid}` (`email`) is readable only by the owner (`uid == request.auth.uid`) or an `ADMIN`.

## Dirty Dozen Payloads (Expected: PERMISSION_DENIED)
1. Unauthenticated read on `/cargas/1`.
2. Unverified email (`email_verified: false`) attempting `create` on `/chapas/1`.
3. Self-privilege-escalation on `/users/{uid}` create with `permissao: "ADMIN"` from a non-admin email.
4. Self-privilege-escalation on `/users/{uid}` update changing `permissao` from `"OPERADOR"` to `"ADMIN"`.
5. `VISUALIZADOR` user attempting to create a `/lancamentos_chapas/1` record.
6. Shadow/ghost field injection (`extraField: true`) on `/chapas/1` create.
7. Oversized string (`nome` > 160 chars) on `/chapas/1` create or update.
8. Identity spoofing (`ownerUid: "other-uid"`) on `/cargas/1` create.
9. Client-forged timestamp (`criadoEm` != `request.time`) on `/lancamentos_chapas/1` create.
10. Overwriting immutable `ownerUid` or `criadoEm` on `/cargas/1` update.
11. Non-owner reading `/users/{otherUid}` without `ADMIN` role.
12. Deleting or tampering with `/historico_alteracoes/1` audit log.
