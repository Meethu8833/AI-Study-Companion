"""add documents

Revision ID: 2d2eec0a39e8
Revises: 416180de8ddf
Create Date: 2026-11-26 17:43:02.250696

Phase 3: the private per-user PDF library. One row per uploaded file; the bytes live in
the configured storage backend under ``storage_key``.

Notes on choices that autogenerate could not have made:

- ``ondelete='RESTRICT'`` on ``user_id``, not CASCADE. Deleting a user with CASCADE would
  drop these rows and leave their files on disk with nothing left to identify them. Account
  deletion has to go through a service that removes the stored files first.
- ``uq_documents_user_id_checksum`` is scoped to the owner, so two users may upload the
  same file, and a user may not upload their own file twice. A global constraint would
  leak the existence of other users' documents.
- ``ck_documents_status_known`` currently allows only ``'uploaded'``. Phase 4 (extraction,
  chunking, embeddings) widens it to include the processing states; because every existing
  row is ``'uploaded'``, that is an ALTER of the constraint with no data rewrite.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '2d2eec0a39e8'
down_revision: Union[str, Sequence[str], None] = '416180de8ddf'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.create_table(
        'documents',
        sa.Column('id', sa.Uuid(), nullable=False),
        sa.Column('user_id', sa.Uuid(), nullable=False),
        sa.Column('title', sa.String(length=255), nullable=False),
        sa.Column('original_filename', sa.String(length=255), nullable=False),
        sa.Column('storage_key', sa.String(length=255), nullable=False),
        sa.Column('mime_type', sa.String(length=127), nullable=False),
        sa.Column('file_size', sa.BigInteger(), nullable=False),
        sa.Column('checksum', sa.String(length=64), nullable=False),
        sa.Column('page_count', sa.Integer(), nullable=False),
        sa.Column('status', sa.String(length=32), server_default=sa.text("'uploaded'"), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.CheckConstraint("status IN ('uploaded')", name=op.f('ck_documents_status_known')),
        sa.CheckConstraint('file_size > 0', name=op.f('ck_documents_file_size_positive')),
        sa.CheckConstraint('length(btrim(original_filename)) > 0', name=op.f('ck_documents_original_filename_not_blank')),
        sa.CheckConstraint('length(btrim(title)) > 0', name=op.f('ck_documents_title_not_blank')),
        sa.CheckConstraint('length(checksum) = 64', name=op.f('ck_documents_checksum_is_sha256_hex')),
        sa.CheckConstraint('page_count > 0', name=op.f('ck_documents_page_count_positive')),
        sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_documents_user_id_users'), ondelete='RESTRICT'),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_documents')),
        sa.UniqueConstraint('storage_key', name='uq_documents_storage_key'),
        sa.UniqueConstraint('user_id', 'checksum', name='uq_documents_user_id_checksum'),
    )
    # Serves the default listing (this user's documents, newest first) and the ownership
    # filter, since user_id is the leftmost column.
    op.create_index('ix_documents_user_id_created_at', 'documents', ['user_id', 'created_at'], unique=False)
    # Supports case-insensitive title search and title ordering within one user's documents.
    op.create_index(
        'ix_documents_user_id_title_lower',
        'documents',
        ['user_id', sa.literal_column('lower(title)')],
        unique=False,
    )


def downgrade() -> None:
    """Downgrade schema.

    Drops the table and both indexes. The stored files are **not** removed: this migration
    knows nothing about the storage backend, and deleting a user's uploads as a side effect
    of a schema rollback would be destructive and irreversible. Clearing the storage root is
    a deliberate, separate operation.
    """
    op.drop_index('ix_documents_user_id_title_lower', table_name='documents')
    op.drop_index('ix_documents_user_id_created_at', table_name='documents')
    op.drop_table('documents')
