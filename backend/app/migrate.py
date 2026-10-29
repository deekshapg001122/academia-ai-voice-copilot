import asyncio
import os
from pathlib import Path

import psycopg


async def main() -> None:
    database_url = os.getenv("DATABASE_URL", "").strip()
    if not database_url:
        raise RuntimeError("Set DATABASE_URL before applying database migrations.")
    migration_path = Path(__file__).resolve().parents[1] / "migrations" / "001_initial_schema.sql"
    migration_sql = migration_path.read_text(encoding="utf-8")
    async with await psycopg.AsyncConnection.connect(
        database_url, connect_timeout=5
    ) as connection:
        async with connection.transaction():
            await connection.execute(migration_sql)
    print(f"Applied migration: {migration_path.name}")


if __name__ == "__main__":
    asyncio.run(main())
