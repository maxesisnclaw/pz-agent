package pzagent.cerebellum;

/**
 * The virtual hand: what the cerebellum "presses" this frame. Main thread only; filled by the brain inside
 * {@code BridgeInputComponent.frameStep}, read by the component's getters a few microseconds later in the same frame.
 * {@code moveX/moveY} are in the engine's screen-iso input space (see {@link #setWorldMove}).
 */
public final class Hand {
    public boolean armed;
    public boolean aim;
    public boolean melee;
    public boolean attack;
    public boolean run;
    public boolean sprint;
    public boolean manualFloorAtk;
    public boolean move;
    public float moveX;
    public float moveY;

    void clear() {
        aim = false;
        melee = false;
        attack = false;
        run = false;
        sprint = false;
        manualFloorAtk = false;
        move = false;
        moveX = 0f;
        moveY = 0f;
    }

    /** World direction (wx, wy) -> input vector: IsoPlayer.updateMovementFromInput maps it back as (my + mx, my - mx). */
    void setWorldMove(float wx, float wy) {
        float len = (float) Math.sqrt(wx * wx + wy * wy);
        if (len < 1e-4f) {
            move = false;
            moveX = 0f;
            moveY = 0f;
            return;
        }
        float nx = wx / len;
        float ny = wy / len;
        move = true;
        moveX = (nx - ny) * 0.5f;
        moveY = (nx + ny) * 0.5f;
    }
}
