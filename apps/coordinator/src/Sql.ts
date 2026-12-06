import { BunServices } from "@effect/platform-bun"
import { PgClient, PgMigrator } from "@effect/sql-pg"
import { PgliteClient, PgliteMigrator } from "@effect/sql-pglite"
import { Config, Effect, FileSystem, Layer, Option, Path } from "effect"
import type { Migrator, SqlClient, SqlError } from "effect/sql"
import { migrations } from "./Migrations.ts"

type Sql = Layer.Layer<SqlClient.SqlClient, SqlError.SqlError | Migrator.MigrationError>

// The Postgres server at DATABASE_URL.
const server = (url: Config.Success<ReturnType<typeof Config.Redacted>>): Sql =>
  PgMigrator.layer({ loader: migrations }).pipe(
    Layer.provideMerge(PgClient.layer({ url })),
    Layer.provide(BunServices.layer)
  )

// A Postgres that runs inside the coordinator process and keeps its data in a
// folder, so the coordinator starts on a laptop with nothing installed.
const embedded = (dataDir: string): Sql =>
  PgliteMigrator.layer({ loader: migrations }).pipe(Layer.provideMerge(PgliteClient.layer({ dataDir })))

// The coordinator's database, migrated before anything else uses it.
export const SqlLive: Layer.Layer<
  SqlClient.SqlClient,
  SqlError.SqlError | Migrator.MigrationError | Config.ConfigError
> = Layer.unwrap(
  Effect.gen(function* () {
    const url = yield* Config.option(Config.Redacted("DATABASE_URL"))
    if (Option.isSome(url)) {
      return server(url.value)
    }
    const dataDir = yield* Config.String("DATA_DIR").pipe(Config.withDefault(".data/postgres"))
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.dirname(path.resolve(dataDir)), { recursive: true }).pipe(Effect.orDie)
    yield* Effect.logWarning(
      `DATABASE_URL is not set, so the coordinator is using an embedded Postgres in ${dataDir}. Use it for local development only.`
    )
    return embedded(dataDir)
  }).pipe(Effect.provide(BunServices.layer))
)
