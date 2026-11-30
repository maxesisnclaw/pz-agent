package pzagent.cerebellum;

import zombie.characters.component.CharacterInputComponent;
import zombie.iso.Vector2;

/**
 * Replaces the player's CharacterInputComponent (same ECS key, so the engine reads it through the very same getters it
 * uses for keyboard and mouse). While {@code hand.armed} the getters return the cerebellum's synthetic inputs, otherwise
 * they fall straight through to the genuine implementation.
 *
 * <p>Safety floor: every override catches Throwable. The first failure disarms the hand for good and asks the brain to
 * put the original component back, because an exception escaping {@code frameStep} would reach
 * {@code IngameState.update}, which answers by saving a "_crash" world and disconnecting.
 */
public final class BridgeInputComponent extends CharacterInputComponent {
    public final Hand hand = new Hand();
    private final CharacterInputComponent original;
    private final Cerebellum brain;
    private volatile boolean faulted;

    BridgeInputComponent(CharacterInputComponent original, Cerebellum brain) {
        this.original = original;
        this.brain = brain;
        setJoypadBind(original.getJoypadBind());
        setForceAim(original.isForceAim());
        setForceRun(original.isForceRun());
        setForceSprint(original.isForceSprint());
        setAllowRun(original.isAllowRun());
        setAllowSprint(original.isAllowSprint());
        setJoypadButtonsActive(original.isJoypadButtonsActive());
        setIgnoreAimingInput(original.isIgnoringAimingInput());
        setIgnoreInputsForDirection(original.isIgnoreInputsForDirection());
    }

    CharacterInputComponent original() {
        return original;
    }

    boolean faulted() {
        return faulted;
    }

    private void fault(Throwable t) {
        hand.armed = false;
        if (!faulted) {
            faulted = true;
            try {
                brain.onComponentFault(t);
            } catch (Throwable ignored) {
                // nothing may escape into the engine
            }
        }
    }

    @Override
    public void frameStep() {
        try {
            super.frameStep();
        } catch (Throwable t) {
            fault(t);
            return;
        }
        if (faulted) {
            return;
        }
        try {
            brain.onFrame(this);
        } catch (Throwable t) {
            fault(t);
        }
    }

    @Override
    public Vector2 getInputMoveVector(Vector2 out) {
        try {
            if (!hand.armed) {
                return super.getInputMoveVector(out);
            }
            if (hand.move) {
                out.set(hand.moveX, hand.moveY);
                out.setLength(hand.run ? 2.0f : 1.95f);
            } else {
                out.set(0f, 0f);
            }
            return out;
        } catch (Throwable t) {
            fault(t);
            out.set(0f, 0f);
            return out;
        }
    }

    @Override
    public boolean isAimKeyDown() {
        try {
            return hand.armed ? hand.aim : super.isAimKeyDown();
        } catch (Throwable t) {
            fault(t);
            return false;
        }
    }

    @Override
    public boolean isPrecisionAimKeyDown() {
        try {
            return hand.armed ? false : super.isPrecisionAimKeyDown();
        } catch (Throwable t) {
            fault(t);
            return false;
        }
    }

    @Override
    public boolean isMeleeButtonDown() {
        try {
            return hand.armed ? hand.melee : super.isMeleeButtonDown();
        } catch (Throwable t) {
            fault(t);
            return false;
        }
    }

    @Override
    public boolean isAttackButtonDown() {
        try {
            return hand.armed ? hand.attack : super.isAttackButtonDown();
        } catch (Throwable t) {
            fault(t);
            return false;
        }
    }

    @Override
    public boolean isRunButtonDown() {
        try {
            return hand.armed ? hand.run : super.isRunButtonDown();
        } catch (Throwable t) {
            fault(t);
            return false;
        }
    }

    @Override
    public boolean isSprintButtonDown() {
        try {
            return hand.armed ? hand.sprint : super.isSprintButtonDown();
        } catch (Throwable t) {
            fault(t);
            return false;
        }
    }

    @Override
    public boolean isManualFloorAtkButtonDown() {
        try {
            return hand.armed ? hand.manualFloorAtk : super.isManualFloorAtkButtonDown();
        } catch (Throwable t) {
            fault(t);
            return false;
        }
    }
}
