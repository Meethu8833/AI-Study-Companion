"""Fixtures for tests that need PostgreSQL.

A separate database (``<POSTGRES_DB>_test``) is created for the session, migrated with
Alembic (so the real migrations are exercised), emptied after every test and dropped at the
end. The development database is never written to.
"""

import uuid
from collections.abc import Callable, Generator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import Connection, Engine, create_engine, pool, text
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import get_settings
from app.core.security import create_access_token
from app.db.session import get_db
from app.main import create_app
from app.models import User
from app.services import auth as auth_service
from app.storage import LocalDocumentStorage, get_document_storage
from tests.support.pdfs import make_pdf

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
        # documents is listed explicitly: its user_id FK is ON DELETE RESTRICT, so CASCADE
        # from users would not reach it and leftover rows would break the next test.
        connection.execute(text("TRUNCATE documents, users, refresh_sessions CASCADE"))


@pytest.fixture
def db(session_factory: sessionmaker[Session]) -> Generator[Session, None, None]:
    session = session_factory()
    try:
        yield session
    finally:
        session.close()


# --------------------------------------------------------------------------------------
# Document fixtures (Phase 3)
# --------------------------------------------------------------------------------------


@pytest.fixture
def storage_root(tmp_path: Path) -> Path:
    """A per-test storage directory under pytest's tmp_path.

    This is the guarantee that tests never write into development or production storage:
    the directory is created by pytest, is unique per test, and the fixture below points
    the application's storage backend at it by overriding ``get_document_storage``. The
    configured ``DOCUMENT_STORAGE_ROOT`` is never read during a test.
    """
    root = tmp_path / "documents"
    root.mkdir()
    return root


@pytest.fixture
def storage(storage_root: Path) -> LocalDocumentStorage:
    """A storage backend rooted in the throwaway directory."""
    return LocalDocumentStorage(storage_root)


@pytest.fixture
def client(
    session_factory: sessionmaker[Session], storage: LocalDocumentStorage
) -> Generator[TestClient, None, None]:
    """API client backed by the test database and the throwaway storage directory.

    Overrides ``get_db`` and ``get_document_storage``, so neither the development database
    nor the configured storage root is touched.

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
    # Points the application at the throwaway storage directory. This is why no test can
    # write into the configured DOCUMENT_STORAGE_ROOT.
    app.dependency_overrides[get_document_storage] = lambda: storage

    with TestClient(app, base_url="https://testserver") as test_client:
        yield test_client


@dataclass
class Account:
    """A registered user plus a ready-to-use Authorization header."""

    user: User
    email: str
    password: str
    headers: dict[str, str]


def _make_account(db: Session, label: str) -> Account:
    """Register a user directly through the service and mint an access token for them.

    Going through the service rather than the HTTP API keeps the document tests focused:
    they are about documents, and a failure here should not look like a document bug.
    """
    email = f"{label}-{uuid.uuid4().hex}@example.com"
    password = f"pw-{uuid.uuid4().hex}"
    user = auth_service.register_user(db, name=f"Test {label}", email=email, password=password)
    token = create_access_token(user.id)
    return Account(
        user=user,
        email=email,
        password=password,
        headers={"Authorization": f"Bearer {token.token}"},
    )


@pytest.fixture
def account(db: Session) -> Account:
    """The primary test user."""
    return _make_account(db, "owner")


@pytest.fixture
def other_account(db: Session) -> Account:
    """A second, unrelated user, for the cross-user isolation tests."""
    return _make_account(db, "other")


@pytest.fixture
def upload_pdf(client: TestClient) -> Callable[..., Any]:
    """Upload a PDF as a given account and return the raw response.

    Keeps the multipart plumbing in one place so each test reads as what it is checking.
    """

    def upload(
        account: Account,
        content: bytes,
        *,
        filename: str = "notes.pdf",
        content_type: str = "application/pdf",
        title: str | None = None,
    ) -> Any:
        data = {"title": title} if title is not None else None
        return client.post(
            "/api/v1/documents",
            headers=account.headers,
            files={"file": (filename, content, content_type)},
            data=data,
        )

    return upload


@pytest.fixture
def stored_document(
    upload_pdf: Callable[..., Any], account: Account
) -> Callable[..., dict[str, Any]]:
    """Upload a PDF and return its metadata, failing loudly if the upload did not work."""

    def store(content: bytes | None = None, **kwargs: Any) -> dict[str, Any]:
        response = upload_pdf(account, content if content is not None else make_pdf(2), **kwargs)
        assert response.status_code == 201, response.text
        return response.json()

    return store
