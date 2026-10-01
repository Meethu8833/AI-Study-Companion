import pytest
from sqlalchemy import text

from app.db.session import get_engine

pytestmark = pytest.mark.integration


def test_database_connection() -> None:
    """Requires PostgreSQL running (docker compose up -d) and backend/.env configured."""
    with get_engine().connect() as connection:
        assert connection.execute(text("SELECT 1")).scalar_one() == 1
