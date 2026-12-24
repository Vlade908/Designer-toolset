use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::Serialize;
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum AppError {
    #[error("{message}")]
    BadRequest {
        code: &'static str,
        message_key: &'static str,
        message: String,
    },
    #[error("{message}")]
    Unauthorized {
        code: &'static str,
        message_key: &'static str,
        message: String,
    },
    #[error("{message}")]
    PaymentRequired {
        code: &'static str,
        message_key: &'static str,
        message: String,
    },
    #[error("{message}")]
    NotFound {
        code: &'static str,
        message_key: &'static str,
        message: String,
    },
    #[error("{message}")]
    PayloadTooLarge {
        code: &'static str,
        message_key: &'static str,
        message: String,
    },
    #[error("{message}")]
    UnsupportedMediaType {
        code: &'static str,
        message_key: &'static str,
        message: String,
    },
    #[error("{message}")]
    UnprocessableEntity {
        code: &'static str,
        message_key: &'static str,
        message: String,
    },
    #[error("{message}")]
    TooManyRequests {
        code: &'static str,
        message_key: &'static str,
        message: String,
    },
    #[error("{message}")]
    ServiceUnavailable {
        code: &'static str,
        message_key: &'static str,
        message: String,
    },
    #[error("{message}")]
    Internal { message: String },
}

impl AppError {
    pub fn bad_request(
        code: &'static str,
        message_key: &'static str,
        message: impl Into<String>,
    ) -> Self {
        Self::BadRequest {
            code,
            message_key,
            message: message.into(),
        }
    }

    pub fn unauthorized(
        code: &'static str,
        message_key: &'static str,
        message: impl Into<String>,
    ) -> Self {
        Self::Unauthorized {
            code,
            message_key,
            message: message.into(),
        }
    }

    pub fn payment_required(
        code: &'static str,
        message_key: &'static str,
        message: impl Into<String>,
    ) -> Self {
        Self::PaymentRequired {
            code,
            message_key,
            message: message.into(),
        }
    }

    pub fn not_found(
        code: &'static str,
        message_key: &'static str,
        message: impl Into<String>,
    ) -> Self {
        Self::NotFound {
            code,
            message_key,
            message: message.into(),
        }
    }

    pub fn payload_too_large(message_key: &'static str, message: impl Into<String>) -> Self {
        Self::PayloadTooLarge {
            code: "PAYLOAD_TOO_LARGE",
            message_key,
            message: message.into(),
        }
    }

    pub fn unsupported_media_type(message_key: &'static str, message: impl Into<String>) -> Self {
        Self::UnsupportedMediaType {
            code: "UNSUPPORTED_MEDIA_TYPE",
            message_key,
            message: message.into(),
        }
    }

    pub fn unprocessable(
        code: &'static str,
        message_key: &'static str,
        message: impl Into<String>,
    ) -> Self {
        Self::UnprocessableEntity {
            code,
            message_key,
            message: message.into(),
        }
    }

    pub fn quota_exceeded(message: impl Into<String>) -> Self {
        Self::TooManyRequests {
            code: "QUOTA_EXCEEDED",
            message_key: "errors.quota.exceeded",
            message: message.into(),
        }
    }

    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::ServiceUnavailable {
            code: "SERVICE_UNAVAILABLE",
            message_key: "errors.service.unavailable",
            message: message.into(),
        }
    }

    pub fn unavailable_with_code(
        code: &'static str,
        message_key: &'static str,
        message: impl Into<String>,
    ) -> Self {
        Self::ServiceUnavailable {
            code,
            message_key,
            message: message.into(),
        }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::Internal {
            message: message.into(),
        }
    }

    pub fn status_code(&self) -> StatusCode {
        match self {
            Self::BadRequest { .. } => StatusCode::BAD_REQUEST,
            Self::Unauthorized { .. } => StatusCode::UNAUTHORIZED,
            Self::PaymentRequired { .. } => StatusCode::PAYMENT_REQUIRED,
            Self::NotFound { .. } => StatusCode::NOT_FOUND,
            Self::PayloadTooLarge { .. } => StatusCode::PAYLOAD_TOO_LARGE,
            Self::UnsupportedMediaType { .. } => StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Self::UnprocessableEntity { .. } => StatusCode::UNPROCESSABLE_ENTITY,
            Self::TooManyRequests { .. } => StatusCode::TOO_MANY_REQUESTS,
            Self::ServiceUnavailable { .. } => StatusCode::SERVICE_UNAVAILABLE,
            Self::Internal { .. } => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    pub fn code_and_key(&self) -> (&'static str, &'static str) {
        match self {
            Self::BadRequest {
                code, message_key, ..
            }
            | Self::Unauthorized {
                code, message_key, ..
            }
            | Self::PaymentRequired {
                code, message_key, ..
            }
            | Self::NotFound {
                code, message_key, ..
            }
            | Self::PayloadTooLarge {
                code, message_key, ..
            }
            | Self::UnsupportedMediaType {
                code, message_key, ..
            }
            | Self::UnprocessableEntity {
                code, message_key, ..
            }
            | Self::TooManyRequests {
                code, message_key, ..
            }
            | Self::ServiceUnavailable {
                code, message_key, ..
            } => (code, message_key),
            Self::Internal { .. } => ("INTERNAL_ERROR", "errors.internal"),
        }
    }
}

#[derive(Debug, Serialize)]
struct ErrorEnvelope {
    error: ErrorBody,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorBody {
    code: &'static str,
    message_key: &'static str,
    request_id: String,
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let status = self.status_code();
        let (code, message_key) = self.code_and_key();
        if status.is_server_error() {
            tracing::error!(code, error = %self, "erro interno no gateway");
        }
        let body = ErrorEnvelope {
            error: ErrorBody {
                code,
                message_key,
                request_id: Uuid::now_v7().to_string(),
            },
        };
        (status, Json(body)).into_response()
    }
}
