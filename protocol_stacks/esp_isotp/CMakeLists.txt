idf_component_register(
    SRCS "src/esp_isotp.c" "src/isotp_core.c"
    INCLUDE_DIRS "inc"
    PRIV_INCLUDE_DIRS "isotp-c"
    REQUIRES esp_driver_twai
    PRIV_REQUIRES esp_timer
)

# Load the configuration of the isotp-c core before anything else, so that the
# stock configuration header of isotp-c turns into a no-op
target_compile_options(${COMPONENT_LIB} PRIVATE
    "SHELL:-include ${CMAKE_CURRENT_SOURCE_DIR}/src/isotp_config.h"
)

# isotp-c exports generic names such as isotp_send(). Keep them private to this
# component, so that an application linking another copy of isotp-c still works.
set(isotp_symbols
    isotp_init_link
    isotp_set_tx_dl
    isotp_get_tx_dl
    isotp_destroy_link
    isotp_poll
    isotp_on_can_message
    isotp_send
    isotp_send_with_id
    isotp_receive
    isotp_set_tx_done_cb
    isotp_set_rx_done_cb
    isotp_memcpy
    isotp_user_send_can
    isotp_user_debug
    isotp_user_get_us
)
foreach(symbol IN LISTS isotp_symbols)
    target_compile_definitions(${COMPONENT_LIB} PRIVATE "${symbol}=isotp_core_${symbol}")
endforeach()
