"""Fixtures for tests that need PostgreSQL.

A separate database (``<POSTGRES_DB>_test``) is created for the session, migrated with
Alembic (so the real migrations are exercised), emptied after every test and dropped at the
end. The development database is never written to.
"""

from collections.abc import Generator
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import Connection, Engine, create_engine, pool, text
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import get_settings
from app.db.session import get_db
from app.main import create_app

BACKEND_DIR = Path(__file__).resolve().parents[2]


def alembic_config(connection: Connection) -> Config:
    """Alembic config bound to ``connection``. No ini file, so app logging is left untouched."""
    config = Config()
    config.set_main_option("script_location", str(BACKEND_DIR / "alembic"))
    config.attributes["connection"] = connection
    return config


@pytest.fixture(scope="session")
def test_engine() -> Generator[Engine, None, None]:
    settings = get_settings()
    admin_engine = create_engine(settings.database_url, isolation_level="AUTOCOMMIT", poolclass=pool.NullPool)
    test_db = admin_engine.dialect.identifier_preparer.quote(f"{settings.POSTGRES_DB}_test")

    with admin_engine.connect() as connection:
        connection.execute(text(f"DROP DATABASE IF EXISTS {test_db} WITH (FORCE)"))
        connection.execute(text(f"CREATE DATABASE {test_db}"))

    engine = create_engine(settings.database_url.set(database=f"{settings.POSTGRES_DB}_test"))
    with engine.begin() as connection:
        command.upgrade(alembic_config(connection), "head")

    yield engine

    engine.dispose()
    with admin_engine.connect() as connection:
        connection.execute(text(f"DROP DATABASE IF EXISTS {test_db} WITH (FORCE)"))
    admin_engine.dispose()


@pytest.fixture
def session_factory(test_engine: Engine) -> Generator[sessionmaker[Session], None, None]:
    # Same options as app.db.session.get_sessionmaker().
    yield sessionmaker(bind=test_engine, autoflush=False, expire_on_commit=False)
    with test_engine.begin() as connection:
        connection.execute(text("TRUNCATE users, refresh_sessions CASCADE"))


@pytest.fixture
def db(session_factory: sessionmaker[Session]) -> Generator[Session, None, None]:
    session = session_factory()
    try:
        yield session
    finally:
        session.close()


@pytest.fixture
def client(session_factory: sessionmaker[Session]) -> Generator[TestClient, None, None]:
    """API client backed by the test database.

    HTTPS base URL so the Secure refresh cookie is stored and sent back like in a browser.
    """
    app = create_app()

    def override_get_db() -> Generator[Session, None, None]:
        session = session_factory()
        try:
            yield session
        finally:
            session.close()

    app.dependency_overrides[get_db] = override_get_db
    with TestClient(app, base_url="https://testserver") as test_client:
        yield test_client
