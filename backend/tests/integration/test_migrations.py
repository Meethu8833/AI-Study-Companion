import pytest
from alembic import command
from sqlalchemy import Engine, inspect

from tests.integration.conftest import alembic_config

pytestmark = pytest.mark.integration

AUTH_TABLES = {"users", "refresh_sessions"}
DOCUMENT_TABLES = {"documents"}
ALL_TABLES = AUTH_TABLES | DOCUMENT_TABLES


def _tables(engine: Engine) -> set[str]:
    return set(inspect(engine).get_table_names())


def test_migrations_downgrade_and_upgrade_cleanly(test_engine: Engine) -> None:
    with test_engine.begin() as connection:
        command.downgrade(alembic_config(connection), "base")
    assert _tables(test_engine) & ALL_TABLES == set()

    with test_engine.begin() as connection:
        command.upgrade(alembic_config(connection), "head")
    assert ALL_TABLES <= _tables(test_engine)


def test_models_match_migrations(test_engine: Engine) -> None:
    """Equivalent of `alembic check`: autogenerate must find nothing to change."""
    with test_engine.begin() as connection:
        command.check(alembic_config(connection))


# --------------------------------------------------------------------------------------
# The documents migration (Phase 3)
# --------------------------------------------------------------------------------------


def test_the_documents_migration_is_reversible_on_its_own(test_engine: Engine) -> None:
    """Downgrading one step removes only `documents`, leaving the auth tables intact."""
    with test_engine.begin() as connection:
        command.downgrade(alembic_config(connection), "-1")
    tables = _tables(test_engine)
    assert "documents" not in tables
    assert AUTH_TABLES <= tables, "the documents downgrade took the auth tables with it"

    with test_engine.begin() as connection:
        command.upgrade(alembic_config(connection), "head")
    assert "documents" in _tables(test_engine)


def test_the_documents_table_has_its_constraints_and_indexes(test_engine: Engine) -> None:
    """The constraints the application's correctness depends on really exist in the database.

    Enforcing duplicate detection and ownership in Python alone would not survive a
    concurrent request, so these are asserted against the live schema.
    """
    inspector = inspect(test_engine)

    unique_names = {constraint["name"] for constraint in inspector.get_unique_constraints("documents")}
    assert "uq_documents_user_id_checksum" in unique_names
    assert "uq_documents_storage_key" in unique_names

    check_names = {constraint["name"] for constraint in inspector.get_check_constraints("documents")}
    assert {
        "ck_documents_file_size_positive",
        "ck_documents_page_count_positive",
        "ck_documents_title_not_blank",
        "ck_documents_original_filename_not_blank",
        "ck_documents_checksum_is_sha256_hex",
        "ck_documents_status_known",
    } <= check_names

    index_names = {index["name"] for index in inspector.get_indexes("documents")}
    assert "ix_documents_user_id_created_at" in index_names
    assert "ix_documents_user_id_title_lower" in index_names


def test_the_user_foreign_key_restricts_deletion(test_engine: Engine) -> None:
    """RESTRICT, not CASCADE: a user delete must not silently orphan stored files."""
    foreign_keys = inspect(test_engine).get_foreign_keys("documents")
    user_fk = next(fk for fk in foreign_keys if fk["referred_table"] == "users")
    assert user_fk["options"].get("ondelete") == "RESTRICT"


def test_document_timestamps_are_timezone_aware(test_engine: Engine) -> None:
    columns = {column["name"]: column for column in inspect(test_engine).get_columns("documents")}
    for name in ("created_at", "updated_at"):
        assert columns[name]["type"].timezone is True, f"{name} is not timestamptz"
