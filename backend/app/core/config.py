from functools import lru_cache
from pathlib import Path
from typing import Annotated, Literal

from pydantic import Field, SecretStr, computed_field, field_validator, model_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict
from sqlalchemy.engine import URL

# backend/.env, resolved from this file so it works regardless of the current working directory.
ENV_FILE = Path(__file__).resolve().parents[2] / ".env"


class Settings(BaseSettings):
    """Application settings, loaded from environment variables (and backend/.env if present)."""

    model_config = SettingsConfigDict(env_file=ENV_FILE, env_file_encoding="utf-8", extra="ignore")

    APP_NAME: str = "AI Study Companion"
    ENVIRONMENT: str = "development"
    API_V1_PREFIX: str = "/api/v1"

    # Database credentials have no defaults on purpose: they must come from the environment.
    POSTGRES_HOST: str = "localhost"
    POSTGRES_PORT: int = 5432
    POSTGRES_USER: str
    POSTGRES_PASSWORD: str
    POSTGRES_DB: str

    # Authentication. The signing secret has no default on purpose: it must come from the environment.
    JWT_SECRET_KEY: SecretStr
    JWT_ALGORITHM: Literal["HS256", "HS384", "HS512"] = "HS256"
    JWT_ISSUER: str = "ai-study-companion"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = Field(default=15, gt=0)
    REFRESH_TOKEN_EXPIRE_DAYS: int = Field(default=7, gt=0)
    REFRESH_COOKIE_NAME: str = "refresh_token"
    # Secure by default. Only a development environment may turn it off (for plain-HTTP local use).
    REFRESH_COOKIE_SECURE: bool = True

    # Exact browser origins allowed to make credentialed requests (CORS) and to call the
    # cookie-authenticated auth endpoints (Origin check). Comma-separated in the environment.
    CORS_ORIGINS: Annotated[list[str], NoDecode] = ["http://localhost:5173"]

    @field_validator("JWT_SECRET_KEY")
    @classmethod
    def _secret_long_enough(cls, value: SecretStr) -> SecretStr:
        if len(value.get_secret_value()) < 32:
            raise ValueError("JWT_SECRET_KEY must be at least 32 characters long")
        return value

    @field_validator("CORS_ORIGINS", mode="before")
    @classmethod
    def _split_origins(cls, value: object) -> object:
        if isinstance(value, str):
            return [origin.strip() for origin in value.split(",") if origin.strip()]
        return value

    @field_validator("CORS_ORIGINS")
    @classmethod
    def _explicit_origins_only(cls, value: list[str]) -> list[str]:
        origins = [origin.rstrip("/") for origin in value]
        if any("*" in origin for origin in origins):
            raise ValueError("CORS_ORIGINS must list explicit origins; wildcards cannot be used with credentials")
        return origins

    @model_validator(mode="after")
    def _secure_cookie_outside_development(self) -> "Settings":
        if not self.REFRESH_COOKIE_SECURE and self.ENVIRONMENT != "development":
            raise ValueError("REFRESH_COOKIE_SECURE may only be false when ENVIRONMENT=development")
        return self

    @computed_field  # type: ignore[prop-decorator]
    @property
    def database_url(self) -> URL:
        """SQLAlchemy URL for PostgreSQL using the psycopg (v3) driver.

        Built with URL.create so special characters in the password are escaped correctly.
        """
        return URL.create(
            drivername="postgresql+psycopg",
            username=self.POSTGRES_USER,
            password=self.POSTGRES_PASSWORD,
            host=self.POSTGRES_HOST,
            port=self.POSTGRES_PORT,
            database=self.POSTGRES_DB,
        )

    @property
    def refresh_cookie_path(self) -> str:
        """The refresh cookie is only sent to the auth endpoints, never to the rest of the API."""
        return f"{self.API_V1_PREFIX}/auth"


@lru_cache
def get_settings() -> Settings:
    """Return the cached settings instance (use this instead of instantiating Settings directly)."""
    return Settings()
