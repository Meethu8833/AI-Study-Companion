import pytest
from alembic import command
from sqlalchemy import Engine, inspect

from tests.integration.conftest import alembic_config

pytestmark = pytest.mark.integration

AUTH_TABLES = {"users", "refresh_sessions"}


def _tables(engine: Engine) -> set[str]:
    return set(inspect(engine).get_table_names())


def test_migrations_downgrade_and_upgrade_cleanly(test_engine: Engine) -> None:
    with test_engine.begin() as connection:
        command.downgrade(alembic_config(connection), "base")
    assert _tables(test_engine) & AUTH_TABLES == set()

    with test_engine.begin() as connection:
        command.upgrade(alembic_config(connection), "head")
    assert AUTH_TABLES <= _tables(test_engine)


def test_models_match_migrations(test_engine: Engine) -> None:
    """Equivalent of `alembic check`: autogenerate must find nothing to change."""
    with test_engine.begin() as connection:
        command.check(alembic_config(connection))
