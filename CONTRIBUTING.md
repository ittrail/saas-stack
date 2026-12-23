# Contributing

Thank you for contributing. The public [development guide](docs/development.md) describes
the repository, local stack, test suites, documentation and screenshot workflow.

## Set up

You need Node.js 24 (24.22.1 or newer) and Docker with Compose 2.24.6+. SDK development additionally uses Go
1.25.13+, Python 3.10+ and .NET 9.

```sh
npm ci
cd docker_compose_pkg_dev
cp .env.example .env
chmod 600 .env
# Configure localtest.me, local secrets and sandbox billing keys.
docker compose -f docker-compose.yml -f compose.build.yaml -f docker-compose.local-http.yml up -d --build
```

Use test/sandbox provider credentials only. Never run an integration fixture or its cleanup
against production.

## Checks

Before opening a pull request, run the relevant checks from the repository root:

```sh
npm run lint
npm run typecheck
npm run test:unit
npm run build --workspace=packages/widgets
npm run docs:check

(cd sdk/go && go test ./...)
(cd sdk/python && pip install -e '.[dev]' && python -m pytest)
(cd sdk/dotnet && dotnet test SaasStack.sln)
```

Run the end-to-end suites that cover your change against a development stack. The
[development guide](docs/development.md#end-to-end-suites) lists them and their provider or
browser requirements.

CI also parses the Compose configurations and builds every service image. Database changes
need an idempotent migration in `database/migrations/` and grants for the
service role; `init-db.sql` alone only initializes fresh clusters.

## Documentation and commits

Update public documentation with behavior and API changes. Do not add internal design
chronicles, deployment notes, customer data or local agent instructions to the repository.
Documentation screenshots must use synthetic fixtures.

Use lowercase conventional commit prefixes such as `feat:`, `fix:`, `docs:`, `test:` and
`chore:`, with an optional scope. Explain the user-visible behavior and why it changed.

## Security and licence

Do not open a public issue for a suspected vulnerability; see [SECURITY.md](SECURITY.md).
Never commit real credentials, `.env` files, account exports or screenshots of live systems.

By contributing, you agree that your contribution is licensed under the project's
[MIT licence](LICENSE).
