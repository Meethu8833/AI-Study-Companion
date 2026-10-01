"""initial empty baseline

Intentionally empty: this is the root of the migration history and proves the
Alembic setup works. Real tables arrive with the first models in later phases.

Revision ID: a86ec448672e
Revises: 
Create Date: 2026-09-30 15:23:18.482439

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'a86ec448672e'
down_revision: Union[str, Sequence[str], None] = None
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    pass


def downgrade() -> None:
    """Downgrade schema."""
    pass
